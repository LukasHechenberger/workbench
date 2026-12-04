import type { MCPPluginConfig } from '@payloadcms/plugin-mcp';
import {
  createUploadMediaTool,
  mcpAccessSettingsContextKey,
  type UploadMediaOptions,
} from './tool';

export {
  decodeUpload,
  type DecodedUpload,
  type DecodeUploadOptions,
  defaultMaxBytes,
  supportedMimeTypes,
  type SupportedMimeType,
  UploadMediaError,
} from './decode';
export {
  mcpAccessSettingsContextKey,
  type MCPTool,
  type UploadMediaField,
  type UploadMediaOptions,
  type UploadMediaResult,
} from './tool';

/** Whether the plugin options let API keys get the collection's "create" setting */
function collectionCreateEnabled(pluginOptions: MCPPluginConfig, collection: string) {
  const enabled = pluginOptions.collections?.[collection]?.enabled;
  return enabled === true || (typeof enabled === 'object' && enabled.create === true);
}

/**
 * Adds the `uploadMedia` tool to the options of `@payloadcms/plugin-mcp`:
 * `mcpPlugin(withUploadMedia(options))`.
 *
 * The tool goes into `mcp.tools`, and `overrideAuth` is chained: it calls your own `overrideAuth`
 * (or the plugin's default API key resolver), then keeps the key's access settings in
 * `req.context`, so the tool can check the key's "<Collection>: create" setting.
 */
export function withUploadMedia(
  pluginOptions: MCPPluginConfig,
  options: UploadMediaOptions = {},
): MCPPluginConfig {
  const { tool, prepare, options: resolved } = createUploadMediaTool(options);
  const { collection } = resolved;

  if (!collectionCreateEnabled(pluginOptions, collection)) {
    throw new Error(
      `withUploadMedia: enable "create" for the "${collection}" collection in the MCP plugin's ` +
        `\`collections\` option (e.g. \`collections: { ${collection}: { enabled: { create: true } } }\`), ` +
        'so API keys get the setting the tool checks.',
    );
  }
  const tools = pluginOptions.mcp?.tools ?? [];
  if (tools.some((existing) => existing.name === tool.name)) {
    throw new Error(`withUploadMedia: there already is an MCP tool named "${tool.name}".`);
  }

  const { overrideAuth } = pluginOptions;

  return {
    ...pluginOptions,
    mcp: { ...pluginOptions.mcp, tools: [...tools, tool] },
    overrideAuth: async (req, getDefaultMcpAccessSettings) => {
      const settings = overrideAuth
        ? await overrideAuth(req, getDefaultMcpAccessSettings)
        : await getDefaultMcpAccessSettings();
      req.context[mcpAccessSettingsContextKey] = settings;
      prepare(req.payload.config);

      return settings;
    },
  };
}
