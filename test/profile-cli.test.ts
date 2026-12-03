import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { run } from "../src/cli/profile.js"

/** What `gridmom profile` printed, and the exit code it left. */
async function invoke(argv: string[]) {
  let out = ""
  const keep = (chunk: string | Uint8Array) => {
    out += String(chunk)
    return true
  }
  vi.spyOn(process.stdout, "write").mockImplementation(keep)
  vi.spyOn(process.stderr, "write").mockImplementation(keep)
  process.exitCode = undefined
  await run(argv)
  const code = process.exitCode
  process.exitCode = undefined
  return { out, code }
}

afterEach(() => vi.restoreAllMocks())

const written = async (profile: unknown) => {
  const path = join(await mkdtemp(join(tmpdir(), "profile-")), "league.json")
  await writeFile(path, typeof profile === "string" ? profile : JSON.stringify(profile))
  return path
}

describe("gridmom profile check", () => {
  it.each([[["--help"]], [["check", "-h"]]])(
    "shows its usage for %j, and exits 0",
    async (argv) => {
      const { out, code } = await invoke(argv)
      expect([code, out]).toEqual([
        0,
        expect.stringContaining("gridmom profile — check a league profile"),
      ])
    },
  )

  it("says a good profile is good, and exits 0", async () => {
    expect(await invoke(["check", "example"])).toEqual({
      out: "example: Example Racing League is good to use.\n",
      code: 0,
    })
  })

  it("names every problem a broken one has, and exits 1", async () => {
    const path = await written({
      id: "x",
      name: "",
      discrod: {},
      schedule: {
        weekday: 9,
        qualiStart: "20:00",
        timezone: "UTC",
        practiceMinutes: 60,
        qualiMinutes: 20,
      },
      entryList: { targetSlots: 10 },
    })
    expect(await invoke(["check", path])).toEqual({
      out:
        `League profile ${path} is invalid in 3 ways:\n` +
        "  - missing `name`\n" +
        "  - `schedule.weekday` must be 1..7 (Monday..Sunday)\n" +
        "  - `discrod` isn't a setting GridMom knows; did you mean `discord`?\n",
      code: 1,
    })
  })

  it.each([
    [
      "a file that isn't there",
      async () => ["check", join(tmpdir(), "no-such-league.json")],
      /Could not read league profile/,
    ],
    [
      "a file that isn't JSON",
      async () => ["check", await written("{ not json")],
      /is not valid JSON/,
    ],
    ["no command", async () => [], /profile needs a command: check/],
    ["no profile", async () => ["check"], /profile check takes one profile/],
    ["two profiles", async () => ["check", "a.json", "b.json"], /profile check takes one profile/],
  ])("exits 3 for %s, saying why", async (_, argv, said) => {
    const { out, code } = await invoke(await argv())
    expect([code, out]).toEqual([3, expect.stringMatching(said)])
  })
})
