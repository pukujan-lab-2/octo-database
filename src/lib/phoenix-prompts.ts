/**
 * Pure helpers for building valid Arize Phoenix v20 prompt payloads.
 * Shared by the MCP server and the Octo CLI (leaf module in src/lib/).
 */

export type PhoenixModelProvider =
  | 'OPENAI'
  | 'AZURE_OPENAI'
  | 'ANTHROPIC'
  | 'GOOGLE'
  | 'DEEPSEEK'
  | 'XAI'
  | 'OLLAMA'
  | 'AWS'
  | 'CEREBRAS'
  | 'FIREWORKS'
  | 'GROQ'
  | 'MOONSHOT'
  | 'MINIMAX'
  | 'PERPLEXITY'
  | 'TOGETHER'
  | 'ZAI'
  | 'META';

export type PhoenixTemplateFormat = 'MUSTACHE' | 'F_STRING' | 'NONE';

export interface PhoenixPromptMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'model' | 'ai' | 'tool';
  content: string;
}

export interface BuildPhoenixPromptVersionInput {
  messages?: PhoenixPromptMessage[];
  system?: string;
  user?: string;
  modelProvider?: PhoenixModelProvider;
  modelName?: string;
  templateFormat?: PhoenixTemplateFormat;
  description?: string;
  metadata?: Record<string, unknown>;
  invocationParameters?: Record<string, unknown>;
}

const PROVIDER_PARAM_TYPE: Record<PhoenixModelProvider, string> = {
  OPENAI: 'openai',
  AZURE_OPENAI: 'azure_openai',
  ANTHROPIC: 'anthropic',
  GOOGLE: 'google',
  DEEPSEEK: 'deepseek',
  XAI: 'xai',
  OLLAMA: 'ollama',
  AWS: 'aws',
  CEREBRAS: 'cerebras',
  FIREWORKS: 'fireworks',
  GROQ: 'groq',
  MOONSHOT: 'moonshot',
  MINIMAX: 'openai',
  PERPLEXITY: 'perplexity',
  TOGETHER: 'together',
  ZAI: 'zai',
  META: 'meta',
};

export function buildPhoenixPromptVersionData(input: BuildPhoenixPromptVersionInput): Record<string, unknown> {
  const provider: PhoenixModelProvider = input.modelProvider ?? 'OPENAI';
  const modelName = input.modelName?.trim() || 'gpt-4o-mini';
  const templateFormat: PhoenixTemplateFormat = input.templateFormat ?? 'MUSTACHE';

  const messages: PhoenixPromptMessage[] = [];
  if (input.messages && input.messages.length > 0) {
    messages.push(...input.messages);
  } else {
    if (input.system !== undefined && input.system.length > 0) {
      messages.push({ role: 'system', content: input.system });
    }
    if (input.user !== undefined && input.user.length > 0) {
      messages.push({ role: 'user', content: input.user });
    }
  }
  if (messages.length === 0) {
    throw new Error('Provide at least one message (messages, system, or user)');
  }

  const paramType = PROVIDER_PARAM_TYPE[provider];
  const invocationParameters = input.invocationParameters ?? {
    type: paramType,
    [paramType]: {},
  };

  return {
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    model_provider: provider,
    model_name: modelName,
    template_type: 'CHAT',
    template_format: templateFormat,
    template: {
      type: 'chat',
      messages,
    },
    invocation_parameters: invocationParameters,
  };
}
