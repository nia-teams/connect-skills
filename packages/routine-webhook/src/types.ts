export interface LocalMcpServerDeclaration { name: string; instructions?: string }
export interface LocalMcpContext {
  routineId: string; topicKey: string; groupChatId: string; serverName: string;
  boundContext?: Record<string, unknown>;
}
export interface RoutineReplyPayload {
  type: 'routine.reply'; eventId: string; routineId: string; topicKey: string;
  content: string; createdAt: string; cursor?: string;
}
export interface RoutineReply extends RoutineReplyPayload { cursor: string }
export type ReturnDelivery = { type: 'wss' } | { type: 'none' } | { type: 'callback'; url: string };
export interface SendOptions {
  topicKey: string; message: string; title?: string; payload?: Record<string, unknown>;
  /**
   * `true` (default) wakes the Agent on new and existing topics.
   * `'human'` notifies human members without waking the Agent.
   * `false` posts without waking the Agent or notifying human members. New topics start archived with zero unread.
   * With `'human'` or `false`, the only return mode is `'none'` (the default).
   */
  wake?: boolean | 'human';
  contextKeys?: string[]; return?: ReturnDelivery; idempotencyKey?: string;
  /** Override the static declarations for this invocation; [] attaches none. */
  mcpServers?: readonly LocalMcpServerDeclaration[];
}
export interface AcceptedReply { accepted: true; teamId: string; groupChatId: string; messageId: string }
export interface Routine {
  routineId: string; teamId: string; agentSlug: string; agentName: string;
  name: string; task: string; enabled: boolean; autoApproveReply: boolean; connectMac: boolean;
  webhookUrl: string; webhookSecret: string; createdAt: string; updatedAt: string;
}
export interface CredentialProfile {
  serverUrl: string; routineId: string; teamId: string; agentSlug: string; agentName: string;
  routineName: string; webhookUrl: string; webhookSecret: string; autoApproveReply: boolean; connectMac?: boolean;
  cursor: string | null; createdAt: string;
}
export interface Credentials { defaultProfile: string; profiles: Record<string, CredentialProfile> }
export interface ConnectStart {
  connectId: string; connectCode: string; pollSecret: string; clientLabel: string;
  expiresInSeconds: number; verificationUrl: string;
}
export interface ApprovedConnection {
  status: 'approved'; teamId: string; agentSlug: string; agentName: string;
  issuer: string; audience: string; expiresInSeconds: number; workloadToken: string;
}
export interface RoutineCreate { name: string; task: string; autoApproveReply?: boolean; connectMac?: boolean }
export interface RoutinePatch extends Partial<RoutineCreate> {
  enabled?: boolean; rotateSecret?: boolean; ensureFollowing?: boolean;
}
