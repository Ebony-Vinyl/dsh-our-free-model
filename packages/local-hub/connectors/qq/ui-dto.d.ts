/** Public DTOs for B7. Management cookie is supplied by the existing host. */
export type QqScene = 'c2c' | 'group' | 'guild-channel' | 'guild-dm'
export interface QqQuotas {
  perChatDay?: number
  globalDay?: number
  imageDay?: number
  voiceSecondsDay?: number
  timezone?: string
  requireMention?: true
  maxActive?: number
  maxPending?: number
}
export interface QqStartRequest {
  credentialRef: string
  defaultModelId: string
  approvedModelIds: string[]
  voiceProfileIds?: string[]
  allowOpenids?: string[]
  allowGroupOpenids?: string[]
  allowGroupMembers?: string[]
  elevatedGroupOpenids?: string[]
  groupAllMessages?: boolean
  guildDm?: boolean
  streaming?: boolean
  mediaHosts?: string[]
  uploadHosts?: string[]
  quotas?: QqQuotas
}
export type QqConnectRequest = Omit<QqStartRequest, 'credentialRef'>
/** Write-only owner submission. Never persist this request in browser state/logs. */
export interface QqCredentialsRequest { appId: string; clientSecret: string; confirmOverwrite?: boolean }
export interface QqCredentialsStatus { configured: boolean; appIdMasked?: string; updatedAt?: string }
export interface QqCredentialsSaved { configured: true; appIdMasked: string }
export interface QqCredentialsDeleted { configured: false }
export interface QqPendingApproval {
  approvalId: string
  scene: QqScene
  actorFingerprint: string
  conversationFingerprint: string
  expiresAt: number
}
export interface QqStatus {
  id: string
  adapter: 'qq.official'
  state: 'stopped' | 'connecting' | 'ready' | 'degraded' | 'error'
  configured: boolean
  errorCode: string | null
  reason: string
  reconnectAttempts: number
  activeMessages: number
  pendingMessages: number
  pairingRequests: QqPendingApproval[]
  realAccount: 'NOT_RUN'
  capabilityState: 'experimental'
}
export interface QqObservedConversation {
  inboundRef: string
  scene: QqScene
  actorFingerprint: string
  conversationFingerprint: string
  replyDeadline: number
  state: 'pending' | 'processing' | 'done' | 'failed' | 'interrupted'
}
export interface QqStatusResponse { channel: QqStatus; observed: QqObservedConversation[] }
export interface QqTestMessageRequest { inboundRef: string; text: string }
export interface QqPairingCodeRequest { inboundRef: string }
export interface QqPairingCodeResponse { code: string; expiresAt: number; conversationFingerprint: string }
export interface QqPairingApprovalRequest { approvalId: string }
export interface QqReceipt { state: 'accepted' | 'audit-pending'; messageId?: string; seq: number }
export interface QqLogoutResponse { loggedOut: true }
// start/connect/stop/test-message/logout return {job:Job}; poll the common B0 jobs API.
