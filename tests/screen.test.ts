import { expect, test } from "bun:test"
import { admit, cleanSummary, discover } from "../src/discover"
import { FakeGitHubClient, buildInspectQuery, buildSkillQuery, toEvidence, type InspectNode } from "../src/github"
import { inferKind, screen, type Evidence } from "../src/screen"

const TODAY = "2026-08-06"

function evidence(over: Partial<Evidence> = {}): Evidence {
  return {
    id: "a/b",
    stars: 100,
    pushed_at: "2026-08-01",
    archived: false,
    fork: false,
    description: "An agent skill.",
    topics: [],
    license: "MIT",
    files: ["README.md", "src"],
    skillFolders: [],
    hasSkill: true,
    hasPlugin: false,
    readme: "Words about it. ".repeat(40),
    ...over,
  }
}

function admitted(items: Array<[string, Evidence | null]>, known: string[] = []) {
  const rejected: Record<string, string[]> = {}
  const entries = admit(new Map(items), new Set(known), TODAY, (id, p) => (rejected[id] = p))
  return { entries, rejected }
}

test("a licensed repo with a skill and a README clears the bar", () => {
  expect(screen(evidence())).toEqual([])
})

test("a repo that is only a landing page is reported", () => {
  const files = [".github", ".gitignore", "LICENSE", "README.md", "files", "index.html"]
  expect(screen(evidence({ files, hasSkill: false, readme: "Claude Code CLI. ".repeat(40) }))).toEqual([
    "only a landing page, no tool",
  ])
  expect(screen(evidence({ files: [...files, "src"] }))).toEqual([])
})

test("no licence, no README and no content are each reported", () => {
  expect(screen(evidence({ license: null }))).toEqual(["no licence"])
  expect(screen(evidence({ readme: "# hi" }))).toEqual(["no real README"])
  expect(screen(evidence({ files: ["README.md", "LICENSE", ".gitignore"] }))).toEqual([
    "no content beyond paperwork files",
  ])
})

test("without a manifest, one passing mention of Claude Code is not enough", () => {
  const readme = "A terminal emulator. ".repeat(40)
  const bare = evidence({
    hasSkill: false,
    description: "A terminal.",
    readme: `${readme} Works with Claude Code.`,
  })
  expect(screen(bare)).toHaveLength(1)
  expect(screen({ ...bare, description: "A terminal for Claude Code" })).toEqual([])
  expect(screen({ ...bare, readme: readme + "Claude Code. ".repeat(5) })).toEqual([])
  // A topic tag is how unrelated repos used to get in.
  expect(screen({ ...bare, topics: ["claude-code"] })).toHaveLength(1)
})

test("a manifest on a repo that never mentions the harness is not enough", () => {
  expect(screen(evidence({ description: "An anime torrent index." }))).toHaveLength(1)
})

test("kind comes from the files", () => {
  expect(inferKind(evidence({ hasPlugin: true }))).toBe("plugin")
  expect(inferKind(evidence())).toBe("skill")
  expect(inferKind(evidence({ hasSkill: false, description: "An MCP server" }))).toBe("mcp")
  expect(inferKind(evidence({ hasSkill: false }))).toBe("tool")
})

test("admit drops a renamed repo that is already listed, ignoring case", () => {
  const { entries } = admitted([["old/name", evidence({ id: "New/Name" })]], ["new/name"])
  expect(entries).toEqual([])
})

test("admit lists two old names of one repo once, under the canonical id", () => {
  const { entries } = admitted([
    ["old/one", evidence({ id: "New/Name" })],
    ["old/two", evidence({ id: "New/Name" })],
  ])
  expect(entries.map((e) => e.id)).toEqual(["New/Name"])
})

test("admit re-applies the health checks to the fresh data", () => {
  const { entries, rejected } = admitted([
    ["a/gone", null],
    ["a/archived", evidence({ id: "a/archived", archived: true })],
    ["a/stale", evidence({ id: "a/stale", pushed_at: "2026-05-08" })],
    ["a/few", evidence({ id: "a/few", stars: 24 })],
  ])
  expect(entries).toEqual([])
  expect(Object.keys(rejected).sort()).toEqual(["a/archived", "a/few", "a/gone", "a/stale"])
})

test("discover screens what search returns", async () => {
  const meta = (id: string) => ({
    id, stars: 100, pushed_at: "2026-08-01", archived: false, description: "d", fork: false,
  })
  const gh = new FakeGitHubClient([meta("a/ok"), meta("a/bad")], new Set(), {
    "a/bad": { license: null },
  })
  expect((await discover(gh, new Set(), TODAY, 10)).map((e) => e.id)).toEqual(["a/ok"])
})

test("cleanSummary drops invisible text and never splits a character", () => {
  expect(cleanSummary("a\u202Eb\u200Bc\u0007 \n d")).toBe("abc d")
  expect(cleanSummary("\u200B")).toBe("No description provided upstream.")
  const cut = cleanSummary("x".repeat(119) + "😀")
  expect(cut).toBe("x".repeat(119))
})

test("toEvidence finds manifests in the conventional places", () => {
  const tree = (...names: string[]) => ({ entries: names.map((name) => ({ name })) })
  const node: InspectNode = {
    nameWithOwner: "a/b", stargazerCount: 30, pushedAt: "2026-08-01T10:00:00Z",
    isArchived: false, isFork: false, description: null, licenseInfo: { spdxId: null },
    repositoryTopics: { nodes: [] }, root: tree("README.md"), skills: null,
    readme: null, readmeLower: { text: "hello" },
  }
  const plain = toEvidence(node)
  expect([plain.hasSkill, plain.hasPlugin, plain.license, plain.readme]).toEqual([
    false, false, "NOASSERTION", "hello",
  ])
  expect(toEvidence({ ...node, skills: tree("pdf") }).skillFolders).toEqual(["pdf"])
  expect(toEvidence({ ...node, root: tree("SKILL.md") }).hasSkill).toBe(true)
  expect(toEvidence({ ...node, root: tree(".claude-plugin") }).hasPlugin).toBe(true)
})

test("buildInspectQuery asks for one alias per id", () => {
  expect(buildInspectQuery(["a/b", "c/d"])).toContain('r1: repository(owner: "c", name: "d")')
})

test("buildSkillQuery never puts an unsafe folder name in the query", () => {
  const q = buildSkillQuery([{ id: "a/b", folders: ['x") { id } evil: object(expression: "', "pdf"] }])
  expect(q).toContain('p0: object(expression: "HEAD:skills/pdf/SKILL.md") { id }')
  expect(q).not.toContain("evil")
})
