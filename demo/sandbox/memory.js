// Stand-in for llm-memory with the tools Exodia calls. The search is a plain count of shared words:
// enough to show the loop, no substitute for the real server (use --memory <url> for that).
const stopWords = new Set(["the", "and", "for", "that", "with", "was", "are", "this", "from", "not", "its", "has", "instead"]);

export class MemoryToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function memoryResult(data) {
  const payload = { ok: true, ...data };
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
}

function words(text) {
  return new Set(
    `${text ?? ""}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 2 && !stopWords.has(word))
  );
}

function requireProject(state, projectId) {
  if (!state.projects.includes(projectId)) {
    throw new MemoryToolError("unknown_project", `project ${projectId} does not exist`);
  }
}

function memoryText({ statement, why, how }) {
  return [statement, why && `Why: ${why}`, how && `How: ${how}`].filter(Boolean).join("\n");
}

function matchesPath(globs, file) {
  return globs.some((glob) => glob === file || (glob.endsWith("/*") && file.startsWith(glob.slice(0, -1))));
}

function search(state, { project_id: projectId, query, limit = 10 }) {
  const wanted = words(query);
  const candidates = [
    ...state.memories.map((memory) => ({
      id: memory.id,
      kind: "memory",
      type: memory.type,
      title: memory.title,
      text: memoryText(memory),
      paths: memory.paths,
      project_id: memory.project_id
    })),
    ...state.episodes.map((episode) => ({
      id: episode.id,
      kind: "episode",
      event_type: episode.event_type,
      text: episode.content,
      project_id: episode.project_id
    }))
  ];
  return candidates
    .filter((item) => item.project_id === projectId)
    .map((item) => ({
      ...item,
      // Exact words only: like the real server without embeddings, there is no similarity to report.
      similarity: null,
      matches: [...words(`${item.title ?? ""} ${item.text}`)].filter((word) => wanted.has(word)).length
    }))
    .filter((item) => item.matches > 1)
    .sort((left, right) => (left.kind === right.kind ? right.matches - left.matches : left.kind === "memory" ? -1 : 1))
    .slice(0, limit)
    .map(({ matches: _matches, ...item }) => item);
}

export function createMemoryTools(store) {
  const common = ["project_id"];
  return {
    "memory.projects": {
      optional: ["action", "project_id", "display_name", "description", "agent_id"],
      run: ({ action = "list", project_id: projectId }) => {
        if (action === "list") {
          return memoryResult({ projects: store.read("memory").projects.map((id) => ({ project_id: id })) });
        }
        const created = store.update("memory", (state) => {
          const isNew = !state.projects.includes(projectId);
          if (isNew) {
            state.projects.push(projectId);
          }
          return isNew;
        });
        return memoryResult({ project: { project_id: projectId }, created });
      }
    },
    "memory.recall": {
      required: [...common, "query"],
      optional: ["kinds", "include_global", "include_closed", "limit", "budget_chars", "max_item_chars", "agent_id"],
      run: (args) => {
        const state = store.read("memory");
        requireProject(state, args.project_id);
        return memoryResult({
          items: search(state, args),
          mode: "words",
          degraded: null,
          truncated: false,
          best_similarity: null
        });
      }
    },
    "memory.digest": {
      required: common,
      optional: ["include_global", "limit", "budget_chars", "agent_id"],
      run: ({ project_id: projectId }) => {
        const state = store.read("memory");
        requireProject(state, projectId);
        const items = state.memories
          .filter((memory) => memory.project_id === projectId && (memory.type === "constraint" || memory.impact === "high"))
          .map(({ id, type, impact, paths, title }) => ({ id, type, impact, paths, title }));
        return memoryResult({ items, truncated: false });
      }
    },
    "memory.for_files": {
      required: [...common, "paths"],
      optional: ["include_global", "limit", "agent_id"],
      run: ({ project_id: projectId, paths }) => {
        const state = store.read("memory");
        requireProject(state, projectId);
        const items = state.memories.filter(
          (memory) => memory.project_id === projectId && paths.some((file) => matchesPath(memory.paths, file))
        );
        return memoryResult({ items, truncated: false });
      }
    },
    "memory.note": {
      required: [...common, "content"],
      optional: ["event_type", "context", "tags", "session_id", "metadata", "ttl_days", "agent_id"],
      run: (args) => {
        const id = store.update("memory", (state) => {
          requireProject(state, args.project_id);
          const episodeId = `ep-${state.nextId++}`;
          state.episodes.push({ id: episodeId, event_type: "observation", ...args });
          return episodeId;
        });
        return memoryResult({ id, kind: "episode", seen_before: 0 });
      }
    },
    "memory.save": {
      required: [...common, "type", "statement"],
      optional: ["title", "why", "how", "impact", "evidence", "tags", "confidence", "paths", "supersedes", "agent_id"],
      run: (args) => {
        if (["decision", "lesson"].includes(args.type) && !args.why) {
          throw new MemoryToolError("invalid_argument", `why is required for a ${args.type}`);
        }
        const id = store.update("memory", (state) => {
          requireProject(state, args.project_id);
          const memoryId = `mem-${state.nextId++}`;
          state.memories.push({ id: memoryId, title: "", impact: "medium", paths: [], ...args });
          return memoryId;
        });
        return memoryResult({ id, created: true });
      }
    },
    "memory.claim": {
      required: [...common, "worktree", "agent_id"],
      optional: ["ttl_minutes"],
      run: ({ project_id: projectId, worktree, agent_id: agentId, ttl_minutes: ttlMinutes = 60 }) =>
        memoryResult(
          store.update("memory", (state) => {
            requireProject(state, projectId);
            const now = Date.now();
            state.claims = state.claims.filter((claim) => Date.parse(claim.expires_at) > now);
            const holder = state.claims.find((claim) => claim.project_id === projectId && claim.worktree === worktree);
            if (holder && holder.agent_id !== agentId) {
              return { acquired: false, claim: holder };
            }
            const claim = {
              project_id: projectId,
              worktree,
              agent_id: agentId,
              expires_at: new Date(now + ttlMinutes * 60000).toISOString()
            };
            state.claims = [...state.claims.filter((entry) => entry !== holder), claim];
            return { acquired: true, claim };
          })
        )
    },
    "memory.release": {
      required: [...common, "worktree", "agent_id"],
      optional: [],
      run: ({ project_id: projectId, worktree, agent_id: agentId }) =>
        memoryResult(
          store.update("memory", (state) => {
            const isMine = (claim) =>
              claim.project_id === projectId && claim.worktree === worktree && claim.agent_id === agentId;
            const released = state.claims.some(isMine);
            state.claims = state.claims.filter((claim) => !isMine(claim));
            return { released };
          })
        )
    }
  };
}
