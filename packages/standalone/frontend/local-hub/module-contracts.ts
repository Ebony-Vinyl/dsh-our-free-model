// Only committed, owner-published management routes go here. Null means the
// DTO/route is still a dependency, not a route guessed by the frontend.
export const moduleRoutes: { hardware: string | null; catalog: string | null; downloads: string | null; locations: string | null;
  agents: string | null; agentJournals: string | null; benchmarks: string | null; chat: string | null } = {
  hardware: null, catalog: null, downloads: null, locations: null,
  agents: null, agentJournals: null, benchmarks: null, chat: null,
}
