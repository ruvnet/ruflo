/** Local, open source ChatGPT client. A profile represents one account and workspace. */
export interface ChatGPTConfig {
  provider: 'chatgpt';
  account?: string;
  directory?: string;
  onAuthorize?: (url: string) => void | Promise<void>;
}

export interface ClaudeConfig {
  provider: 'claude';
  userProfileId: string;
  accessToken: string;
  /** Unix milliseconds */
  expiresAt?: number;
}

export type LocalConfig = { provider: 'local'; port?: number };
export type AIAuthConfig = ChatGPTConfig | ClaudeConfig | LocalConfig;
export type Provider = AIAuthConfig['provider'];
export type Billing = { chatgpt: 'chatgpt-plan'; claude: 'claude-linked'; local: 'local' };
export type GenerateRequest<P extends Provider> = {
  model: string;
  prompt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxTokens?: P extends 'chatgpt' ? never : number;
};
export interface Generation<P extends Provider> {
  provider: P;
  billing: Billing[P];
  model: string;
  text: string;
}
export type AIAuthClient<P extends Provider> = P extends Provider
  ? {
      readonly provider: P;
      readonly billing: Billing[P];
      generate(request: GenerateRequest<P>): Promise<Generation<P>>;
    } & (P extends 'chatgpt'
      ? {
          login(options?: { signal?: AbortSignal }): Promise<void>;
          logout(options?: { signal?: AbortSignal }): Promise<void>;
        }
      : {})
  : never;

export declare function createAIAuth<C extends AIAuthConfig>(config: C): AIAuthClient<C['provider']>;
export declare class AIAuthError extends Error {
  private constructor(code: string);
  readonly code: string;
}

/** Backend only. Issue a fresh, short lived client assertion on each call. */
export interface ClaudeOperator {
  clientId: string;
  getClientAssertion(): Promise<string>;
  signal?: AbortSignal;
}
export interface ClaudeGrant {
  connectionId: string;
  userProfileId: string;
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  refreshExpiresAt?: number;
}
export declare function beginClaudeLink(
  options: ClaudeOperator & {
    userProfileId: string;
    redirectUri: string;
    offlineAccess?: boolean;
  },
): Promise<{
  approvalUrl: string;
  finish(callbackUrl: string): Promise<ClaudeGrant>;
}>;
/** Lock the tenant record across reading, refreshing and saving both replacement tokens. */
export declare function refreshClaudeLink(
  options: ClaudeOperator & {
    userProfileId: string;
    connectionId: string;
    refreshToken: string;
  },
): Promise<Required<ClaudeGrant>>;
export declare function revokeClaudeLink(options: ClaudeOperator & { connectionId: string }): Promise<void>;
