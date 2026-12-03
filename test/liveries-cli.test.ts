import { zipSync } from "fflate"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { unzipSync } from "fflate"

import { AcsmError } from "../src/acsm/client.js"
import { AcsmAuthError, PasswordChangeRequiredError } from "../src/acsm/session.js"
import {
  USAGE,
  UsageError,
  exitFor,
  main,
  parseArgs,
  renderPlan,
  wontComeRight,
} from "../src/cli/liveries.js"
import { SqliteClaimStore } from "../src/liveries/claims.js"
import { SqliteLiveryStore } from "../src/liveries/store.js"
import type { Entrant } from "../src/acsm/types.js"
import {
  LiveryApplyError,
  MultiClassError,
  PracticeRestartError,
  RosterChangedError,
} from "../src/liveries/apply.js"
import { LiveryPackError, readLiveryPack } from "../src/liveries/pack.js"
import { LiveryPlanError, planLiveries } from "../src/liveries/plan.js"
import { acsmStub } from "./support/acsm-stub.js"
import { championship, championshipClass, entryList, raceEvent } from "./support/build.js"
import { dds } from "./support/dds.js"

const CAR = "rss_formula_hybrid_2021"
const bytes = (s: string) => new TextEncoder().encode(s)
const skin = () => zipSync({ "livery.dds": dds(), "ui_skin.json": bytes("{}") })

const person = (over: Partial<Entrant>): Partial<Entrant> => ({ Model: CAR, Skin: "", ...over })

// Runs the command whole, which reads a league profile.
beforeEach(() => vi.stubEnv("GRIDMOM_PROFILE", "example"))
afterEach(() => vi.unstubAllEnvs())

describe("gridmom liveries arguments", () => {
  it("takes a championship id and a pack", () => {
    expect(parseArgs(["abc", "--zip", "pack.zip"])).toMatchObject({
      championshipId: "abc",
      zip: "pack.zip",
      push: false,
    })
  })

  it("defaults to a preview", () => {
    // The destructive option is the one you have to type, not the one you
    // forget to turn off.
    expect(parseArgs(["abc", "--zip", "p.zip"]).push).toBe(false)
    expect(parseArgs(["abc", "--zip", "p.zip", "--push"]).push).toBe(true)
  })

  it("reads a restart round", () => {
    expect(parseArgs(["abc", "--zip", "p.zip", "--restart", "2"]).restart).toBe(2)
  })

  it("refuses a restart round that is not a round number", () => {
    for (const bad of ["0", "-1", "two", "1.5", ""]) {
      expect(() => parseArgs(["abc", "--zip", "p.zip", "--restart", bad]), bad).toThrowError(
        UsageError,
      )
    }
  })

  it("refuses an option value that is obviously another option", () => {
    // `--zip --push` would otherwise read "--push" as a filename and silently
    // drop the flag, so the write never happens and nothing says why.
    expect(() => parseArgs(["abc", "--zip", "--push"])).toThrowError(/looks like another option/)
  })

  it("refuses an unknown option", () => {
    expect(() => parseArgs(["abc", "--zip", "p.zip", "--force"])).toThrowError(
      /Unknown option --force/,
    )
  })

  it("refuses a second positional, which is usually a forgotten --zip", () => {
    expect(() => parseArgs(["abc", "pack.zip"])).toThrowError(/The pack goes after --zip/)
  })

  it("prints usage on --help without needing anything else", () => {
    expect(parseArgs(["--help"])).toMatchObject({ help: true })
  })
})

describe("rendering a livery plan", () => {
  const champ = (entrants: Partial<Entrant>[], events = [raceEvent({ EntryList: {} })]) =>
    championship({
      Name: "September 2026",
      Classes: [championshipClass({ Entrants: entryList(entrants) })],
      Events: events,
    })

  const packOf = (...drivers: string[]) =>
    readLiveryPack(zipSync(Object.fromEntries(drivers.map((d) => [`${CAR}/${d}.zip`, skin()]))))

  it("shows the skin each driver moves from and to", () => {
    const plan = planLiveries(
      champ([person({ Name: "Avery", Skin: "avery_old" })]),
      "champ-1",
      packOf("Avery"),
    )
    const out = renderPlan(plan)
    expect(out).toContain("September 2026 — liveries")
    expect(out).toContain("avery_old → Avery")
  })

  it("passes on what the driver was told about a texture", () => {
    const noMips = dds(64)
    new DataView(noMips.buffer).setUint32(28, 1, true)
    const pack = readLiveryPack(
      zipSync({
        [`${CAR}/Avery.zip`]: zipSync({ "livery.dds": noMips, "ui_skin.json": bytes("{}") }),
      }),
    )
    const plan = planLiveries(champ([person({ Name: "Avery" })]), "champ-1", pack)
    expect(renderPlan(plan)).toMatch(/livery\.dds: It has no mipmaps where 64x64 needs 7/)
  })

  it("says (no skin) rather than printing nothing", () => {
    const plan = planLiveries(champ([person({ Name: "Avery" })]), "champ-1", packOf("Avery"))
    expect(renderPlan(plan)).toContain("(no skin) → Avery")
  })

  it("marks an already-assigned driver as a file replacement, not as nothing", () => {
    // Both drivers are in the run. The difference the preview has to show is
    // what each one does: jordaN's row changes the entry list, Avery's replaces
    // the files the entry list already points at. Reading "nothing to do" next
    // to a driver whose livery is in the pack is how a corrected livery got
    // left on the cutting-room floor.
    const plan = planLiveries(
      champ([person({ Name: "Avery", Skin: "Avery" }), person({ Name: "jordaN" })]),
      "champ-1",
      packOf("Avery", "jordaN"),
    )
    const out = renderPlan(plan)
    expect(out).toMatch(/Avery\s+Avery \(already assigned, files replaced\)/)
    expect(out).toContain("1 of 2 changes the entry list")
    expect(out).toContain("(no skin) → jordaN")
    expect(out).toContain("1 of 2")
  })

  it("warns loudly about a round the change would not reach", () => {
    // The failure this exists to prevent: the write lands in the database and
    // the race still runs the old livery.
    const uuid = "11111111-1111-1111-1111-111111111111"
    const plan = planLiveries(
      champ(
        [person({ Name: "Avery", InternalUUID: uuid })],
        [
          raceEvent({
            EntryList: entryList([person({ Name: "Avery", InternalUUID: uuid })]),
          }),
        ],
      ),
      "champ-1",
      packOf("Avery"),
    )
    expect(renderPlan(plan)).toContain("Rounds 1 keep their own entry-list skins")
  })

  it("says nothing about unreachable rounds when there are none", () => {
    const plan = planLiveries(champ([person({ Name: "Avery" })]), "champ-1", packOf("Avery"))
    expect(renderPlan(plan)).not.toContain("keep their own entry-list skins")
  })

  it("mentions rounds that have already been raced, and that it is cosmetic", () => {
    const plan = planLiveries(
      champ(
        [person({ Name: "Avery" })],
        [
          raceEvent({
            EntryList: {},
            StartedTime: "2026-09-02T20:00:00Z",
            CompletedTime: "2026-09-02T21:00:00Z",
            Sessions: { RACE: { Name: "Race", Results: { Type: "RACE" } } },
          }),
        ],
      ),
      "champ-1",
      packOf("Avery"),
    )
    expect(renderPlan(plan)).toContain("Rounds 1 have already been raced")
  })

  it("says nothing about racing when only the practice server has run", () => {
    // The output Avery saw: round 1 untouched, its looping practice live, and
    // GridMom announcing it had been raced.
    const plan = planLiveries(
      champ(
        [person({ Name: "Avery" })],
        [raceEvent({ EntryList: {}, StartedTime: "2026-09-02T19:00:00Z" })],
      ),
      "champ-1",
      packOf("Avery"),
    )
    expect(renderPlan(plan)).not.toContain("already been raced")
  })

  it("names the practice restart when one was asked for", () => {
    const plan = planLiveries(champ([person({ Name: "Avery" })]), "champ-1", packOf("Avery"))
    expect(renderPlan(plan, 2)).toContain("restart round 2's looping practice server")
    expect(renderPlan(plan)).not.toContain("looping practice server")
  })

  it("says the championship goes unwritten when no assignment changes", () => {
    // Not "nothing to do" — the files still go up. What is skipped is the
    // championship POST, which is a whole-championship replace and not
    // something to do for no reason.
    const plan = planLiveries(
      champ([person({ Name: "Avery", Skin: "Avery" })]),
      "champ-1",
      packOf("Avery"),
    )
    const out = renderPlan(plan)
    expect(out).toContain("Every skin is already assigned")
    expect(out).toContain("the championship is not written")
  })
})

describe("what an error means for the exit code", () => {
  it("calls a refusal a 2 and a failure a 3", () => {
    expect(exitFor(new LiveryPackError("x"))?.code).toBe(2)
    expect(exitFor(new LiveryPlanError("x", "entrant"))?.code).toBe(2)
    expect(exitFor(new LiveryPlanError("x", "championship"))?.code).toBe(2)
    expect(exitFor(new RosterChangedError("x"))?.code).toBe(2)
    expect(exitFor(new MultiClassError(2))?.code).toBe(2)
    expect(exitFor(new PracticeRestartError(1, new Error("x")))?.code).toBe(3)
    expect(exitFor(new LiveryApplyError("x"))?.code).toBe(3)
    expect(exitFor(new AcsmError("x"))?.code).toBe(3)
  })

  it("matches the LiveryApplyError subclasses before LiveryApplyError itself", () => {
    // The part of the mapping that is invisible in the source and breaks
    // silently: all three of these *are* LiveryApplyErrors, so a branch order
    // that reaches the general case first turns every refusal into a 3 telling
    // somebody to report a bug about a championship GridMom simply won't write.
    expect(new MultiClassError(2)).toBeInstanceOf(LiveryApplyError)
    expect(new RosterChangedError("x")).toBeInstanceOf(LiveryApplyError)
    expect(new PracticeRestartError(1, new Error("x"))).toBeInstanceOf(LiveryApplyError)
    expect(exitFor(new MultiClassError(2))?.code).toBe(2)
    expect(exitFor(new RosterChangedError("x"))?.code).toBe(2)
  })

  it("leaves a usage mistake to the usage block", () => {
    expect(exitFor(new UsageError("x"))).toBeUndefined()
  })

  it("says where an ACSM error came from", () => {
    expect(exitFor(new AcsmError("500 from /championships"))?.message).toBe(
      "ACSM: 500 from /championships",
    )
  })

  it("no longer has an exit code for a pack that changes nothing", () => {
    // The pack is always uploaded now, so an apply never does nothing and the
    // help must not offer a code for it.
    //
    // Exit 1 has since come back for a different question — an empty queue, no
    // recorded liveries, no claims — which is a real state a script wants to
    // branch on rather than the vanished one. So this checks the meaning is
    // gone rather than the digit.
    expect(USAGE).not.toContain("nothing to do")
    expect(USAGE).not.toContain("already assigned")
    expect(USAGE).toContain("  1  nothing there")
  })
})

describe("gridmom liveries --carset", () => {
  const CHAMP = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

  const scratch = async () => {
    const dir = await mkdtemp(join(tmpdir(), "gridmom-carset-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    return { dir, db: join(dir, "liveries.db"), out: join(dir, "carset.zip") }
  }

  const captureStdout = () => {
    const written: string[] = []
    const original = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stdout.write
    return { written, restore: () => (process.stdout.write = original) }
  }

  it("parses the flags", () => {
    expect(parseArgs(["abc", "--carset", "out.zip", "--store", "s.db"])).toMatchObject({
      championshipId: "abc",
      carset: "out.zip",
      store: "s.db",
      noStore: false,
    })
    expect(parseArgs(["abc", "--zip", "p.zip", "--no-store"]).noStore).toBe(true)
  })

  it("refuses to upload and build a carset in one run", async () => {
    // They are opposite directions: one writes to the server, the other writes
    // a file for drivers out of what the server already has.
    expect(await main(["abc", "--zip", "p.zip", "--carset", "out.zip"])).toBe(3)
  })

  it("writes an archive Content Manager can install, from what was recorded", async () => {
    const { db, out } = await scratch()
    const store = await SqliteLiveryStore.open(db)
    await store.record(
      CHAMP,
      [
        {
          carModel: CAR,
          driverName: "Avery",
          skinFolder: "Avery",
          files: [
            { name: "livery.dds", bytes: bytes("pixels") },
            { name: "preview.jpg", bytes: bytes("jpeg") },
          ],
          totalBytes: 10,
        },
      ],
      new Date(),
      "zip",
    )
    store.close()

    const out1 = captureStdout()
    const code = await main([CHAMP, "--carset", out, "--store", db])
    out1.restore()

    expect(code).toBe(0)
    const entries = unzipSync(new Uint8Array(await readFile(out)))
    expect(Object.keys(entries)).toContain(`content/cars/${CAR}/skins/Avery/livery.dds`)
    expect(out1.written.join("")).toContain("Content Manager")
  })

  it("exits 1 with an explanation when nothing has been recorded", async () => {
    const { db, out } = await scratch()
    expect(await main([CHAMP, "--carset", out, "--store", db])).toBe(1)
  })

  it("says which drivers will show as blank tiles", async () => {
    const { db, out } = await scratch()
    const store = await SqliteLiveryStore.open(db)
    await store.record(
      CHAMP,
      [
        {
          carModel: CAR,
          driverName: "Bob",
          skinFolder: "Bob",
          files: [{ name: "livery.dds", bytes: bytes("x") }],
          totalBytes: 1,
        },
      ],
      new Date(),
      "zip",
    )
    store.close()

    const captured = captureStdout()
    await main([CHAMP, "--carset", out, "--store", db])
    captured.restore()
    expect(captured.written.join("")).toMatch(/No preview.jpg for Bob/)
  })
})

describe("gridmom liveries --import", () => {
  const CHAMP = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

  it("says what's wrong with a texture it imports anyway", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gridmom-import-"))
    const zip = join(dir, "skins.zip")
    const stock = join(dir, "originals")
    await mkdir(join(stock, CAR, "skins", "21New"), { recursive: true })
    const noMips = dds(64)
    new DataView(noMips.buffer).setUint32(28, 1, true)
    await writeFile(
      zip,
      zipSync({
        [`skins/${CAR}/skins/Collected/livery.dds`]: noMips,
        [`skins/${CAR}/skins/Collected/ui_skin.json`]: bytes("{}"),
      }),
    )

    const written: string[] = []
    const capture = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk))
      return true
    })
    try {
      expect(await main(["--import", zip, "--stock", stock, "--store", join(dir, "l.db")])).toBe(0)
    } finally {
      capture.mockRestore()
      await rm(dir, { recursive: true, force: true })
    }
    expect(written.join("")).toMatch(/livery\.dds: It has no mipmaps where 64x64 needs 7/)
  })

  it("adds collected skins to the carset of every championship racing the car, only with --push", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gridmom-import-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const db = join(dir, "liveries.db")
    const zip = join(dir, "skins.zip")
    const out = join(dir, "carset.zip")
    const stock = join(dir, "originals")
    await mkdir(join(stock, CAR, "skins", "21New"), { recursive: true })
    await writeFile(
      zip,
      zipSync({
        [`skins/${CAR}/skins/Collected/livery.dds`]: dds(),
        [`skins/${CAR}/skins/Collected/ui_skin.json`]: bytes("{}"),
      }),
    )
    const store = await SqliteLiveryStore.open(db)
    await store.record(
      CHAMP,
      [
        {
          carModel: CAR,
          driverName: "Avery",
          skinFolder: "Avery",
          files: [{ name: "livery.dds", bytes: bytes("x") }],
          totalBytes: 1,
        },
      ],
      new Date(),
      "discord",
    )
    store.close()

    const quiet = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      expect(await main(["--import", zip, "--stock", stock, "--store", db])).toBe(0)
      expect(await main([CHAMP, "--carset", out, "--store", db])).toBe(0)
      const before = Object.keys(unzipSync(new Uint8Array(await readFile(out))))
      expect(before).not.toContain(`content/cars/${CAR}/skins/Collected/livery.dds`)

      expect(await main(["--import", zip, "--stock", stock, "--store", db, "--push"])).toBe(0)
      expect(await main([CHAMP, "--carset", out, "--store", db])).toBe(0)
    } finally {
      quiet.mockRestore()
    }
    const after = Object.keys(unzipSync(new Uint8Array(await readFile(out))))
    expect(after).toContain(`content/cars/${CAR}/skins/Collected/livery.dds`)
    expect(after).toContain(`content/cars/${CAR}/skins/Avery/livery.dds`)
  })

  it("takes no championship id, since every championship shares the library", async () => {
    expect(await main(["abc", "--import", "skins.zip", "--stock", "o"])).toBe(3)
  })

  it("needs the cars' originals, or every skin that came with a car would go in", async () => {
    expect(await main(["--import", "skins.zip"])).toBe(3)
  })
})

describe("gridmom liveries --claims", () => {
  const CHAMP = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
  const AVERY = "111111111111111111"

  const scratch = async () => {
    const dir = await mkdtemp(join(tmpdir(), "gridmom-claims-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    return { db: join(dir, "liveries.db") }
  }

  const captureStdout = () => {
    const written: string[] = []
    const original = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stdout.write
    return { written, restore: () => (process.stdout.write = original) }
  }

  const roster = () =>
    championship({
      Name: "September 2026",
      Classes: [championshipClass({ Entrants: entryList([person({ Name: "Avery" })]) })],
    })

  it("parses the flags", () => {
    expect(parseArgs(["abc", "--claims"]).claims).toBe(true)
    expect(parseArgs(["abc", "--release", AVERY]).release).toBe(AVERY)
  })

  it("won't list claims and upload in the same run", async () => {
    expect(await main(["abc", "--claims", "--zip", "p.zip"])).toBe(3)
  })

  it("lists who is claimed as whom, with the sign-up beside it", async () => {
    const { db } = await scratch()
    const store = await SqliteClaimStore.open(db)
    await store.claim(CHAMP, roster(), "Avery", AVERY, { discordHandle: "avery" })
    await store.rememberHandleHint("Avery", "someone_else", new Date())
    store.close()

    const out = captureStdout()
    const code = await main([CHAMP, "--claims", "--store", db])
    out.restore()

    expect(code).toBe(0)
    expect(out.written.join("")).toContain("Avery")
    expect(out.written.join("")).toMatch(/sign-up says "someone_else"/)
  })

  it("exits 1 and says why when nobody has claimed anything", async () => {
    const { db } = await scratch()
    const out = captureStdout()
    const code = await main([CHAMP, "--claims", "--store", db])
    out.restore()
    expect(code).toBe(1)
    expect(out.written.join("")).toMatch(/nobody can upload a livery through Discord/)
  })

  it("releases a claim and says the name is free", async () => {
    const { db } = await scratch()
    const store = await SqliteClaimStore.open(db)
    await store.claim(CHAMP, roster(), "Avery", AVERY)
    store.close()

    const out = captureStdout()
    const code = await main([CHAMP, "--release", AVERY, "--push", "--yes", "--store", db])
    out.restore()

    expect(code).toBe(0)
    expect(out.written.join("")).toMatch(/free for someone else to claim/)
  })

  it("previews a release rather than doing it without --push", async () => {
    // Irreversible, leaves no audit row, and frees the name for anyone to
    // take — so a mistyped-but-valid Discord id was the one mistake in this
    // CLI that handed somebody else a driver's identity.
    const { db } = await scratch()
    const store = await SqliteClaimStore.open(db)
    await store.claim(CHAMP, roster(), "Avery", AVERY)
    store.close()

    const out = captureStdout()
    const code = await main([CHAMP, "--release", AVERY, "--store", db])
    out.restore()

    expect(code).toBe(0)
    expect(out.written.join("")).toMatch(/Re-run with --push/)

    const after = await SqliteClaimStore.open(db)
    expect(await after.forDiscordUser(CHAMP, AVERY)).toMatchObject({ entrantName: "Avery" })
    after.close()
  })

  it("exits 1 releasing an account that holds nothing", async () => {
    const { db } = await scratch()
    expect(await main([CHAMP, "--release", AVERY, "--store", db])).toBe(1)
  })
})

describe("gridmom liveries --watch", () => {
  it("parses the flags", () => {
    expect(parseArgs(["abc", "--drain", "--push", "--watch"]).watch).toBe(true)
    expect(parseArgs(["abc", "--drain", "--push", "--watch", "--interval", "30"])).toMatchObject({
      intervalSeconds: 30,
    })
  })

  it("leaves the interval unset unless it was asked for", () => {
    // Not defaulted at parse time on purpose. It was, and the guard below —
    // `intervalSeconds !== undefined && !watch` — could then never be false, so
    // every run without --watch died on it. The default lives at the point of
    // use, and the usage text is the one place that states it.
    expect(parseArgs(["abc", "--drain"]).intervalSeconds).toBeUndefined()
    expect(parseArgs(["abc", "--drain", "--interval", "30"]).intervalSeconds).toBe(30)
    expect(USAGE).toContain("default: 120")
  })

  it("previews a pack without --watch, which the interval guard used to refuse", async () => {
    // The regression this pins is the whole --zip path: the primary documented
    // command exited 3 on a guard about a flag the operator never typed.
    const CHAMP = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    const dir = await mkdtemp(join(tmpdir(), "gridmom-zip-"))
    const packPath = join(dir, "pack.zip")
    await writeFile(packPath, zipSync({ [`${CAR}/Avery.zip`]: skin() }))
    const stub = await acsmStub(
      CHAMP,
      championship({
        ID: CHAMP,
        Name: "September 2026",
        Classes: [championshipClass({ Entrants: entryList([person({ Name: "Avery" })]) })],
        Events: [raceEvent({ EntryList: {} })],
      }),
    )

    try {
      expect(await main([CHAMP, "--zip", packPath, "--base-url", stub.baseUrl, "--no-store"])).toBe(
        0,
      )
    } finally {
      await stub.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("refuses a interval tight enough to hammer the server", () => {
    // A login and an export every couple of seconds, against a box that is also
    // running races.
    expect(() => parseArgs(["abc", "--drain", "--interval", "1"])).toThrow(/at least 5 seconds/)
    expect(() => parseArgs(["abc", "--drain", "--interval", "soon"])).toThrow(/at least 5 seconds/)
  })

  /**
   * A watcher that only previews looks exactly like one that works — in the
   * logs, in the process list, and in the profile — while applying nothing.
   */
  it("refuses to watch without --push", async () => {
    expect(await main(["abc", "--drain", "--watch"])).toBe(3)
  })

  it("refuses --watch on its own", async () => {
    expect(await main(["abc", "--watch"])).toBe(3)
  })
})

describe("what stops the drain watcher", () => {
  /**
   * Any AcsmAuthError used to stop it, and login() raises one for every answer
   * that isn't a redirect. A 429 from ACSM's login limiter or a 500 while it
   * restarted then stopped the watcher for good, and under a container restart
   * policy turned into a burst of immediate re-logins.
   */
  it.each([
    ["the login limiter's 429", 429],
    ["a manager restarting", 500],
    ["a proxy in front of it", 502],
    ["a session that expired mid-pass", undefined],
  ])("keeps going through %s", (_, status) => {
    expect(wontComeRight(new AcsmAuthError("login failed", status))).toBe(false)
  })

  it.each([
    ["the login page re-rendered", 200],
    ["a 401", 401],
    ["a 403", 403],
  ])("stops on %s, which is ACSM turning the account down", (_, status) => {
    expect(wontComeRight(new AcsmAuthError("login failed", status))).toBe(true)
  })

  it("stops when the account needs a new password", () => {
    expect(wontComeRight(new PasswordChangeRequiredError("set one", "/account/new-password"))).toBe(
      true,
    )
  })

  it("leaves every other failure to the backoff", () => {
    expect(wontComeRight(new Error("fetch failed"))).toBe(false)
  })
})
