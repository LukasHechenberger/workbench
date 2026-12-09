---
'@lhechenberger/payload-mcp-upload-media': minor
---

Derive the tool parameters of `fields` from the collection's field config: `localized` defaults to the field's setting, and `required` to the field's setting for fields other than `alt` (which stays required by default; `{ name: 'alt', required: false }` makes it optional). A text field that isn't localized in the collection now takes one value instead of one per locale. Select and radio fields take one of their options, relationship and upload fields describe the related collection and send numeric IDs as numbers. A field the collection doesn't have, or can't take as one value, makes only these tools fail, with the reason in their description and errors. `completeMediaUpload` names the right tool for an upload of another collection, and the README explains how long staged files stay in a public Blob store.
