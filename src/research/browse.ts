import { research, type Outcome, type ResearchDeps } from "./run.js";

export interface BrowseRequest {
  question: string;
  query?: string;
  subject?: string;
  url?: string;
  progress?: (query: string, searchNumber: number) => Promise<void>;
}

// The caller validates the owner's message and query before invoking this function.
export function browse(deps: ResearchDeps, request: BrowseRequest, signal: AbortSignal): Promise<Outcome> {
  return research({ ...deps, ...(request.progress ? { progress: request.progress } : {}) }, {
    text: request.question,
    question: request.question,
    ...(request.query ? { query: request.query } : {}),
    ...(request.url ? { url: request.url } : {}),
    ...(request.subject ? { subject: request.subject } : {}),
  }, signal);
}
