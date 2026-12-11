// Only committed, owner-published management routes go here. Null means the
// DTO/route is still a dependency, not a route guessed by the frontend.
export const moduleRoutes: { hardware: string | null; catalog: string | null; downloads: string | null; locations: string | null;
  agents: string | null; agentJournals: string | null; benchmarks: string | null; chat: string | null } = {
  hardware: '/hardware', catalog: '/catalog', downloads: '/downloads', locations: '/model-location',
  agents: '/agents', agentJournals: '/agents/journal', benchmarks: '/llm/bench', chat: '/llm/chat',
}
