import type { Kind } from "./schema"

// What a repo actually contains, as opposed to what its search result claims.
// Everything here except the numbers and booleans is text written by whoever
// owns the repo: it is only ever matched against patterns, never interpreted.
export interface Evidence {
  // Canonical name. GitHub follows renames, so this can differ from the id
  // that was asked for.
  id: string
  stars: number
  pushed_at: string
  archived: boolean
  fork: boolean
  description: string | null
  topics: string[]
  license: string | null
  files: string[]
  // Names directly under skills/, whatever they are.
  skillFolders: string[]
  hasSkill: boolean
  hasPlugin: boolean
  readme: string
}

export const MIN_README_CHARS = 400

const HARNESS = /claude[\s_-]*code|claude[\s_-]*skills?|agent[\s_-]*skills?|\bSKILL\.md\b|\.claude\/|claude[\s_-]*plugin/i
const HARNESS_ALL = new RegExp(HARNESS.source, "gi")

// CONTRIBUTING.md's bar is "ships a SKILL.md, a plugin.json, or is a
// documented tool for the harness". One passing mention in a long README (a
// badge, a "works with" list) does not document anything, so a repo that
// ships neither file must say it in its name or description, or repeatedly.
// Topics do not count: a stray topic tag is how every off-topic entry so far
// got in.
export function documentsHarness(e: Evidence): boolean {
  const mentions = e.readme.match(HARNESS_ALL)?.length ?? 0
  const headline = HARNESS.test(`${e.id} ${e.description ?? ""}`)
  return mentions >= 5 || (headline && mentions >= 1)
}

// Shipping a manifest is not enough on its own either: some repos bolt one onto
// an unrelated product and never mention it.
function mentionsHarness(e: Evidence): boolean {
  return HARNESS.test([e.id, e.description ?? "", ...e.topics, e.readme].join(" "))
}

const PAPERWORK = /^(readme|license|licence|copying|contributing|code_of_conduct|security|changelog|notice)\b|^\.(git|github|gitignore|gitattributes|editorconfig)$/i

// A README, a web page and pictures, with nothing to install or read. Fake
// installers are built this way: the button leads to a page that hands the
// visitor a script, which the repo itself never contains.
const LANDING = /^(index\.html|files|assets|images?|docs|\.nojekyll|cname)$/i

function isLandingPageOnly(files: string[]): boolean {
  return files.some((f) => /^index\.html$/i.test(f)) && files.every((f) => PAPERWORK.test(f) || LANDING.test(f))
}

// Returns every reason a repo misses the bar, empty when it clears it.
// Stars, age, archive and fork status are isEligible's job.
export function screen(e: Evidence): string[] {
  const problems: string[] = []
  if (e.license === null) problems.push("no licence")
  if (e.readme.trim().length < MIN_README_CHARS) problems.push("no real README")
  if (!e.files.some((f) => !PAPERWORK.test(f))) problems.push("no content beyond paperwork files")
  if (isLandingPageOnly(e.files)) problems.push("only a landing page, no tool")
  if (!e.hasSkill && !e.hasPlugin && !documentsHarness(e)) {
    problems.push("no SKILL.md, no plugin manifest, not documented for the harness")
  } else if (!mentionsHarness(e)) {
    problems.push("ships a manifest but never mentions the harness")
  }
  return problems
}

export function inferKind(e: Evidence): Kind {
  if (e.hasPlugin) return "plugin"
  if (e.hasSkill) return "skill"
  if (/\bmcp\b|model context protocol/i.test([e.id, e.description ?? ""].join(" "))) return "mcp"
  return "tool"
}
