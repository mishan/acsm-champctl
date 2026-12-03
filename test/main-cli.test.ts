import { afterEach, describe, expect, it, vi } from "vitest"

import { run } from "../src/cli/main.js"

/** What a run printed, and the exit code it left. */
async function invoke(argv: string[]) {
  let out = ""
  let err = ""
  const write = (to: "out" | "err") => (chunk: string | Uint8Array) => {
    if (to === "out") out += String(chunk)
    else err += String(chunk)
    return true
  }
  vi.spyOn(process.stdout, "write").mockImplementation(write("out"))
  vi.spyOn(process.stderr, "write").mockImplementation(write("err"))
  process.exitCode = undefined
  await run(argv)
  const code = process.exitCode
  process.exitCode = undefined
  return { out, err, code }
}

afterEach(() => vi.restoreAllMocks())

describe("the gridmom command", () => {
  it.each([
    ["archive", "gridmom archive — keep a copy of every championship export"],
    ["championship", "gridmom championship — create a championship"],
    ["finalize", "gridmom finalize — set a race's format and push it"],
    ["liveries", "gridmom liveries — upload custom liveries and assign them"],
    ["serve", "gridmom serve — the GridMom web UI"],
    ["bot", "gridmom bot — GridMom's voice in Discord"],
    ["upload", "gridmom upload — takes livery uploads from one-time links"],
    ["spectator", "gridmom spectator — records every race from a car parked on the server"],
    ["mcp", "Usage: gridmom mcp"],
    ["check", "gridmom — championship sanity checker"],
    ["profile", "gridmom profile — check a league profile"],
  ])("hands %s the rest of the line, and it answers for itself", async (command, says) => {
    const { out, err } = await invoke([command, "--help"])
    expect(out + err).toContain(says)
  })

  it("names every command when asked, and says it was asked nothing with no command", async () => {
    const asked = await invoke(["--help"])
    expect(asked.code).toBeUndefined()
    for (const c of ["check", "list", "laps", "archive", "serve", "bot", "mcp"])
      expect(asked.out).toMatch(new RegExp(`^  ${c} `, "m"))
    expect((await invoke([])).code).toBe(2)
  })

  it("refuses a command it doesn't have", async () => {
    const { err, code } = await invoke(["frobnicate"])
    expect([err.split("\n")[0], code]).toEqual(['gridmom: no command "frobnicate"', 2])
  })
})
