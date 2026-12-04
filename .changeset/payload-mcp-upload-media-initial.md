---
'@lhechenberger/payload-mcp-upload-media': minor
---

Initial release: an `uploadMedia` tool for `@payloadcms/plugin-mcp` that uploads an image (base64, checked with sharp, 3 MB by default) with its alt text per locale through the collection's normal upload path. `withUploadMedia(options)` adds it to the plugin's options.
