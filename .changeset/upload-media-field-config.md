---
'@lhechenberger/payload-mcp-upload-media': minor
---

Derive the tool parameters of `fields` from the collection's field config: `localized` and `required` default to the field's settings (instead of `true`), select and radio fields take one of their options, relationship and upload fields describe the related collection and send numeric IDs as numbers, and unknown or unsupported fields are refused. `completeMediaUpload` names the right tool for an upload of another collection, and the README explains how long staged files stay in a public Blob store.
