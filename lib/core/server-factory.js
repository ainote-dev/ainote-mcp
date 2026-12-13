import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ToolRegistry } from './tool-registry.js';
import { getConfig } from './config-manager.js';
import { createApiClient } from '../utils/api-client.js';
import { getSharedTools } from '../tools/shared-tools.js';
import { getChatGptTools } from '../tools/chatgpt-tools.js';
import { getDevDocTools } from '../tools/dev-doc-tools.js';
import { getOnboardingTools } from '../tools/onboarding-tools.js';
import { toErrorContent } from '../tools/internal/formatters.js';
import { getOwnVersion } from './update-check.js';

function buildServerInfo(profile) {
  return {
    name: `ainote-mcp-${profile}`,
    version: getOwnVersion()
  };
}

function registerTools(registry, { includeChatGpt }) {
  // Onboarding tools are always registered (work without API key)
  registry.registerMany(getOnboardingTools());
  registry.registerMany(getSharedTools());
  registry.registerMany(getDevDocTools());

  if (includeChatGpt) {
    registry.registerMany(getChatGptTools());
  }
}

// The notice goes after the tool's own content so consumers that read content[0] keep working.
async function withNotice(result, updateNotice) {
  const notice = await updateNotice?.take?.();
  if (!notice) return result;
  const content = Array.isArray(result?.content) ? result.content : [];
  return { ...result, content: [...content, { type: 'text', text: notice }] };
}

function createServer({ profile, defaultAuthContext, updateNotice } = {}) {
  const config = getConfig();
  const includeChatGpt = profile === 'chatgpt' && config.features.chatgptSupport;
  const registry = new ToolRegistry();

  registerTools(registry, { includeChatGpt });

  const server = new Server(buildServerInfo(profile), {
    capabilities: {
      tools: {}
    }
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: registry.listDefinitions()
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const { name, arguments: args } = request.params;
      console.error(`[MCP] Calling tool: ${name}`, JSON.stringify(args));

      const authContext = extra?.authInfo ?? defaultAuthContext;
      const apiClient = createApiClient(authContext);

      const result = await registry.execute(name, args, {
        apiClient,
        request,
        extra
      });

      console.error(`[MCP] Tool ${name} completed successfully`);
      return withNotice(result, updateNotice);
    } catch (error) {
      console.error(`[MCP] Tool error:`, error);
      return withNotice(toErrorContent(error), updateNotice);
    }
  });

  return { server, registry };
}

export function createClaudeServer(options = {}) {
  return createServer({ profile: 'claude', ...options });
}

export function createChatGptServer(options = {}) {
  return createServer({ profile: 'chatgpt', ...options });
}

export function createServerForProfile(profile, options = {}) {
  return createServer({ profile, ...options });
}
