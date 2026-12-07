import type { MCPPluginConfig } from '@payloadcms/plugin-mcp';
import { mcpAccessSettingsContextKey, resolveOptions, type UploadMediaOptions } from './options';
import { receiveRouteUpload } from './storage';
import { createTwoStepTools, setApiKeysCollectionSlug, uploadRoutePath } from './two-step';
import { createUploadMediaTool } from './upload-media';

export {
  checkFileContent,
  type ContentCheck,
  decodeUpload,
  type DecodedUpload,
  type DecodeUploadOptions,
  defaultMaxBytes,
  defaultMimeTypes,
  matchesMimeType,
  scriptableMimeTypes,
  type UploadedFile,
  UploadMediaError,
} from './decode';
export type { UploadMediaResult } from './document';
export {
  mcpAccessSettingsContextKey,
  type MCPTool,
  type TwoStepUploadOptions,
  type UploadMediaField,
  type UploadMediaOptions,
} from './options';
export type { PendingUpload } from './records';
export {
  defaultRouteMaxBytes,
  routeStorage,
  type StoredUploadArgs,
  type UploadStorage,
  type UploadTarget,
} from './storage';
export { cleanupMediaUploads } from './two-step';

/** Whether the plugin options let API keys get the collection's "create" setting */
function collectionCreateEnabled(pluginOptions: MCPPluginConfig, collection: string) {
  const enabled = pluginOptions.collections?.[collection]?.enabled;
  return enabled === true || (typeof enabled === 'object' && enabled.create === true);
}

/**
 * Adds the media upload tools to the options of `@payloadcms/plugin-mcp`:
 * `mcpPlugin(withUploadMedia(options))`.
 *
 * - `uploadMedia` takes small files as base64.
 * - `createMediaUpload` and `completeMediaUpload` take files the agent uploads with `curl`, so the
 *   content never goes through the model (unless `twoStep: false`).
 *
 * The tools go into `mcp.tools`, and `overrideAuth` is chained: it calls your own `overrideAuth`
 * (or the plugin's default API key resolver), then keeps the key's access settings in
 * `req.context`, so the tools can check the key's "<Collection>: create" setting. The upload route
 * of the two-step upload is an endpoint of the MCP API keys collection
 * (`PUT /api/payload-mcp-api-keys/media-upload/:id`), added through `overrideApiKeyCollection`.
 */
export function withUploadMedia(
  pluginOptions: MCPPluginConfig,
  options: UploadMediaOptions = {},
): MCPPluginConfig {
  const resolved = resolveOptions(options);
  const { collection, twoStep } = resolved;

  if (!collectionCreateEnabled(pluginOptions, collection)) {
    throw new Error(
      `withUploadMedia: enable "create" for the "${collection}" collection in the MCP plugin's ` +
        `\`collections\` option (e.g. \`collections: { ${collection}: { enabled: true } }\`), ` +
        'so API keys get the setting the tools check.',
    );
  }

  const localizedTools = [
    createUploadMediaTool(resolved),
    ...(twoStep ? createTwoStepTools(resolved, twoStep) : []),
  ];
  const tools = pluginOptions.mcp?.tools ?? [];
  for (const { tool } of localizedTools) {
    if (tools.some((existing) => existing.name === tool.name)) {
      throw new Error(`withUploadMedia: there already is an MCP tool named "${tool.name}".`);
    }
  }

  const { overrideAuth, overrideApiKeyCollection } = pluginOptions;

  return {
    ...pluginOptions,
    mcp: { ...pluginOptions.mcp, tools: [...tools, ...localizedTools.map(({ tool }) => tool)] },
    overrideAuth: async (req, getDefaultMcpAccessSettings) => {
      const settings = overrideAuth
        ? await overrideAuth(req, getDefaultMcpAccessSettings)
        : await getDefaultMcpAccessSettings();
      req.context[mcpAccessSettingsContextKey] = settings;
      for (const { prepare } of localizedTools) prepare(req.payload.config);

      return settings;
    },
    overrideApiKeyCollection: (apiKeyCollection) => {
      const collectionConfig = overrideApiKeyCollection
        ? overrideApiKeyCollection(apiKeyCollection)
        : apiKeyCollection;
      if (!twoStep) return collectionConfig;

      setApiKeysCollectionSlug(collectionConfig.slug);
      const endpoints = collectionConfig.endpoints || [];
      // Another `withUploadMedia` may have added it already
      if (endpoints.some((endpoint) => endpoint.path === uploadRoutePath)) return collectionConfig;

      return {
        ...collectionConfig,
        endpoints: [
          ...endpoints,
          { path: uploadRoutePath, method: 'put', handler: receiveRouteUpload },
        ],
      };
    },
  };
}
