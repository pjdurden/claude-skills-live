import type { Evidence } from "./screen"

export interface RepoMeta {
  id: string
  stars: number
  pushed_at: string
  archived: boolean
  description: string | null
  fork: boolean
}

export interface GitHubClient {
  searchRepos(query: string, max: number): Promise<RepoMeta[]>
  getRepos(ids: string[]): Promise<Map<string, RepoMeta | null>>
  inspectRepos(ids: string[]): Promise<Map<string, Evidence | null>>
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export type ThrottleAction = "backoff" | "throw" | "proceed"

export function throttleAction(
  status: number,
  headers: Headers,
  attempts: number,
): ThrottleAction {
  if (status >= 200 && status < 300) return "proceed"

  if (status === 429) {
    return attempts < 5 ? "backoff" : "throw"
  }

  if (status === 403) {
    const hasRateLimitHeaders =
      headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")

    if (hasRateLimitHeaders) {
      return attempts < 5 ? "backoff" : "throw"
    } else {
      return "throw"
    }
  }

  return "throw"
}

export function buildBatchQuery(ids: string[]): string {
  const parts = ids.map((id, i) => {
    const [owner, name] = id.split("/")
    return `  r${i}: repository(owner: "${owner}", name: "${name}") { ...M }`
  })
  return [
    "query {",
    ...parts,
    "}",
    "fragment M on Repository {",
    "  nameWithOwner",
    "  stargazerCount",
    "  pushedAt",
    "  isArchived",
    "  isFork",
    "  description",
    "}",
  ].join("\n")
}

export function buildInspectQuery(ids: string[]): string {
  const parts = ids.map((id, i) => {
    const [owner, name] = id.split("/")
    return `  r${i}: repository(owner: "${owner}", name: "${name}") { ...E }`
  })
  return [
    "query {",
    ...parts,
    "}",
    "fragment E on Repository {",
    "  nameWithOwner stargazerCount pushedAt isArchived isFork description",
    "  licenseInfo { spdxId }",
    "  repositoryTopics(first: 20) { nodes { topic { name } } }",
    // Flat on purpose: asking for every entry's own tree makes GitHub answer
    // 502 for any repo with a few hundred skills. See buildSkillQuery.
    '  root: object(expression: "HEAD:") { ... on Tree { entries { name } } }',
    '  skills: object(expression: "HEAD:skills") { ... on Tree { entries { name } } }',
    '  readme: object(expression: "HEAD:README.md") { ... on Blob { text } }',
    '  readmeLower: object(expression: "HEAD:readme.md") { ... on Blob { text } }',
    "}",
  ].join("\n")
}

// Second look, only for repos whose SKILL.md is not at the root: does one of
// the first few folders in skills/ hold one? A skill anywhere else is missed,
// which only costs the repo its shortcut, since it still passes the bar if its
// README documents the harness. .claude/skills is left out deliberately: that
// is where a project keeps skills for its own contributors.
//
// Folder names are chosen by the repo's owner and land inside a GraphQL string,
// so anything outside this allow-list is skipped rather than escaped.
const SAFE_NAME = /^[A-Za-z0-9._-]+$/

export function buildSkillQuery(repos: Array<{ id: string; folders: string[] }>): string {
  const parts = repos.map(({ id, folders }, i) => {
    const [owner, name] = id.split("/")
    const paths = folders.filter((f) => SAFE_NAME.test(f)).slice(0, 5)
    const probes = paths.map((f, j) => `p${j}: object(expression: "HEAD:skills/${f}/SKILL.md") { id }`)
    return `  r${i}: repository(owner: "${owner}", name: "${name}") { id ${probes.join(" ")} }`
  })
  return ["query {", ...parts, "}"].join("\n")
}

interface TreeNode {
  entries?: Array<{ name: string }>
}

export interface InspectNode {
  nameWithOwner: string
  stargazerCount: number
  pushedAt: string | null
  isArchived: boolean
  isFork: boolean
  description: string | null
  licenseInfo: { spdxId: string | null } | null
  repositoryTopics: { nodes: Array<{ topic: { name: string } }> }
  root: TreeNode | null
  skills: TreeNode | null
  readme: { text?: string | null } | null
  readmeLower: { text?: string | null } | null
}

export function toEvidence(node: InspectNode): Evidence {
  const names = (t: TreeNode | null) => (t?.entries ?? []).map((e) => e.name)
  const root = names(node.root)
  return {
    id: node.nameWithOwner,
    stars: node.stargazerCount,
    pushed_at: (node.pushedAt ?? "1970-01-01").slice(0, 10),
    archived: node.isArchived,
    fork: node.isFork,
    description: node.description,
    topics: node.repositoryTopics.nodes.map((n) => n.topic.name),
    license: node.licenseInfo ? (node.licenseInfo.spdxId ?? "NOASSERTION") : null,
    files: root,
    skillFolders: names(node.skills),
    hasSkill: root.some((f) => /^skill\.md$/i.test(f)),
    hasPlugin: root.includes(".claude-plugin"),
    readme: node.readme?.text ?? node.readmeLower?.text ?? "",
  }
}

export interface GraphQLError {
  type?: string
  message?: string
}

export interface GraphQLBody {
  data?: unknown
  errors?: GraphQLError[]
}

function describeErrors(errors: GraphQLError[]): string {
  return errors
    .map((e) => `${e.type ?? "UNKNOWN"}: ${e.message ?? "(no message)"}`)
    .join("; ")
}

// GitHub's GraphQL API answers rate limits, query timeouts and permission
// failures with HTTP 200 and {"data": null, "errors": [{"type": "RATE_LIMITED"}]}.
// Reading only res.ok therefore turns a throttled minute into "every repo in
// the index was deleted". A NOT_FOUND error is the one benign case: it is how
// the API reports a single dead repo inside an otherwise good batch, and the
// corresponding alias is simply null.
//
// Returns a diagnostic message when the body must not be trusted, else null.
export function graphqlFailure(body: GraphQLBody): string | null {
  const errors = body.errors ?? []
  const fatal = errors.filter((e) => e.type !== "NOT_FOUND")
  if (fatal.length > 0) {
    return `graphql returned ${fatal.length} error(s): ${describeErrors(fatal)}`
  }
  if (body.data === null || body.data === undefined) {
    const suffix = errors.length > 0 ? ` (errors: ${describeErrors(errors)})` : ""
    return `graphql returned no data${suffix}`
  }
  return null
}

function toMeta(node: {
  nameWithOwner: string
  stargazerCount: number
  pushedAt: string
  isArchived: boolean
  isFork: boolean
  description: string | null
}): RepoMeta {
  return {
    id: node.nameWithOwner,
    stars: node.stargazerCount,
    pushed_at: node.pushedAt.slice(0, 10),
    archived: node.isArchived,
    description: node.description,
    fork: node.isFork,
  }
}

export class RealGitHubClient implements GitHubClient {
  constructor(private token: string) {}

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "skills-live",
    }
  }

  async searchRepos(query: string, max: number): Promise<RepoMeta[]> {
    const out: RepoMeta[] = []
    pageLoop: for (let page = 1; out.length < max && page <= 10; page++) {
      let attempts = 0
      while (true) {
        const url =
          `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}` +
          `&sort=stars&order=desc&per_page=100&page=${page}`
        const res = await fetch(url, { headers: this.headers() })
        attempts++

        const action = throttleAction(res.status, res.headers, attempts)

        if (action === "backoff") {
          await Bun.sleep(2000 * page)
          continue
        }

        if (action === "throw") {
          throw new Error(`search failed: ${res.status} ${await res.text()}`)
        }

        // action === "proceed"
        const body = (await res.json()) as { items?: Array<Record<string, unknown>> }
        const items = body.items ?? []
        if (items.length === 0) break pageLoop
        for (const it of items) {
          out.push({
            id: String(it.full_name),
            stars: Number(it.stargazers_count),
            pushed_at: String(it.pushed_at).slice(0, 10),
            archived: Boolean(it.archived),
            description: (it.description as string | null) ?? null,
            fork: Boolean(it.fork),
          })
        }
        break
      }
    }
    return out.slice(0, max)
  }

  // A secondary rate limit arrives as a 403 with retry-after partway through a
  // run of batches. Without a retry it killed the whole refresh.
  private async graphql(query: string): Promise<Record<string, unknown>> {
    for (let attempts = 1; ; attempts++) {
      const res = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      })
      const action = throttleAction(res.status, res.headers, attempts)
      if (action === "backoff") {
        await Bun.sleep(1000 * (Number(res.headers.get("retry-after")) || 60))
        continue
      }
      if (action === "throw") throw new Error(`graphql failed: ${res.status} ${await res.text()}`)
      const body = (await res.json()) as GraphQLBody
      const failure = graphqlFailure(body)
      if (failure !== null) throw new Error(`graphql failed: ${res.status} ${failure}`)
      return body.data as Record<string, unknown>
    }
  }

  async getRepos(ids: string[]): Promise<Map<string, RepoMeta | null>> {
    const out = new Map<string, RepoMeta | null>()
    for (const group of chunk(ids, 100)) {
      const data = await this.graphql(buildBatchQuery(group))
      group.forEach((id, i) => {
        const node = data[`r${i}`]
        out.set(id, node ? toMeta(node as Parameters<typeof toMeta>[0]) : null)
      })
    }
    return out
  }

  async inspectRepos(ids: string[]): Promise<Map<string, Evidence | null>> {
    const out = new Map<string, Evidence | null>()
    const inspect = async (group: string[]): Promise<void> => {
      let data: Record<string, unknown>
      try {
        data = await this.graphql(buildInspectQuery(group))
      } catch (err) {
        // GitHub answers 502 or 504 when a batch takes it too long, and one
        // huge repo is enough. Halve until that repo is alone, then leave it
        // out: it is still unlisted, so tomorrow's run tries it again.
        if (!/graphql failed: 50[234]/.test(String(err))) throw err
        if (group.length === 1) {
          console.log(`could not inspect ${group[0]}: GitHub timed out`)
          return
        }
        const half = Math.ceil(group.length / 2)
        await inspect(group.slice(0, half))
        await inspect(group.slice(half))
        return
      }
      group.forEach((id, i) => {
        const node = data[`r${i}`]
        out.set(id, node ? toEvidence(node as InspectNode) : null)
      })
    }
    for (const group of chunk(ids, 10)) await inspect(group)

    const unsure = [...out.values()].filter(
      (e): e is Evidence => e !== null && !e.hasSkill && e.skillFolders.length > 0,
    )
    for (const group of chunk(unsure, 20)) {
      const data = await this.graphql(
        buildSkillQuery(group.map((e) => ({ id: e.id, folders: e.skillFolders }))),
      )
      group.forEach((e, i) => {
        const probes = Object.entries((data[`r${i}`] ?? {}) as Record<string, unknown>)
        e.hasSkill = probes.some(([key, value]) => key !== "id" && value !== null)
      })
    }
    return out
  }
}

export class FakeGitHubClient implements GitHubClient {
  constructor(
    private repos: RepoMeta[],
    private gone: Set<string> = new Set(),
    private evidence: Record<string, Partial<Evidence>> = {},
  ) {}

  async searchRepos(_query: string, max: number): Promise<RepoMeta[]> {
    return this.repos.slice(0, max)
  }

  async getRepos(ids: string[]): Promise<Map<string, RepoMeta | null>> {
    const out = new Map<string, RepoMeta | null>()
    for (const id of ids) {
      if (this.gone.has(id)) out.set(id, null)
      else out.set(id, this.repos.find((r) => r.id === id) ?? null)
    }
    return out
  }

  // Healthy by default, so a test only spells out what it wants to be wrong.
  async inspectRepos(ids: string[]): Promise<Map<string, Evidence | null>> {
    const out = new Map<string, Evidence | null>()
    for (const [id, meta] of await this.getRepos(ids)) {
      out.set(
        id,
        meta && {
          ...meta,
          topics: [],
          license: "MIT",
          files: ["README.md", "SKILL.md"],
          skillFolders: [],
          hasSkill: true,
          hasPlugin: false,
          readme: "An agent skill. ".repeat(40),
          ...this.evidence[id],
        },
      )
    }
    return out
  }
}
