---
'@lhechenberger/payload-mcp-upload-media': minor
---

Initial release: image upload tools for `@payloadcms/plugin-mcp`, added with `withUploadMedia(options)`. `createMediaUpload` and `completeMediaUpload` let an agent upload a file with `curl` (to a route on the Payload server, or straight to Vercel Blob), so its content never goes through the model; `uploadMedia` takes small files as base64. The files are checked with sharp and go through the collection's normal upload path, with their alt text per locale.
