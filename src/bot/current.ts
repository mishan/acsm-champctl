/**
 * Which championship a command or the drain acts on, when it names none.
 *
 * A pin was the only way to choose while two seasons overlap, and a pin left on
 * a finished season went on sending uploads and incident claims to it, with
 * nothing to say so: the upload succeeded, for last month. So a pin counts only
 * while its championship has racing to come.
 */

import type { AcsmReader } from "../acsm/client.js"
import type { Championship } from "../acsm/types.js"
import type { FinishedChampionships } from "./finished.js"
import { eventHasResults, events } from "../acsm/view.js"
import { isFinished } from "./nightly.js"

/**
 * Every round started and the last one raced. `isFinished` alone counts a round
 * started once its looping practice server opens, which for the last round is a
 * week before its race, and a season must keep its uploads until then.
 */
function over(c: Championship): boolean {
  return isFinished(c) && eventHasResults(events(c).at(-1))
}

export interface Running {
  championship: Championship
  championshipId: string
}

export type Problem = { problem: string }

export interface CurrentOptions {
  reader: AcsmReader
  pinned?: string
  /** Championships already found finished, which needn't be read again. */
  finished?: FinishedChampionships
  /**
   * Keep a finished pin until another championship has raced a round: an
   * incident from a season's last race is reported after it, and belongs to it.
   */
  untilNextStarts?: boolean
  /** Told each time a finished pin is passed over, with the one used instead. */
  stalePin?: (pinned: Championship, used: Running) => void
}

/** The championships that aren't finished. */
export async function running(
  reader: AcsmReader,
  finished?: FinishedChampionships,
): Promise<Running[] | Problem> {
  let summaries: Awaited<ReturnType<AcsmReader["listChampionships"]>>
  try {
    summaries = await reader.listChampionships()
  } catch (e) {
    return {
      problem:
        `I can't reach Server Manager to work out which championship this is for. ` +
        `Try again in a minute; if it keeps happening, tell an admin. ` +
        `(${e instanceof Error ? e.message : String(e)})`,
    }
  }

  const live: Running[] = []
  const done = finished?.all()
  for (const summary of summaries) {
    const id = summary.ID
    if (!id || done?.has(id)) continue
    try {
      const championship = await reader.exportChampionship(id)
      // A finished championship cannot be acted on — the same test the
      // nightly report uses to decide there is nothing left to say about one.
      if (!over(championship)) live.push({ championship, championshipId: id })
      else finished?.add(id)
    } catch {
      // One unreadable championship should not stop an upload for a different
      // one. If it was the only one, the count below says so anyway.
    }
  }
  return live
}

/**
 * The pinned championship while it has racing to come, else the one that
 * does. Refuses ambiguity rather than picking: two unfinished championships is
 * a real state for a league running a second series, and quietly choosing one
 * puts a livery on the wrong car — a failure nobody would look for, because
 * the upload succeeded.
 */
export async function currentChampionship(
  o: CurrentOptions,
  read?: Running[] | Problem,
): Promise<Running | Problem> {
  let stale: Championship | undefined
  if (o.pinned) {
    let championship: Championship
    try {
      championship = await o.reader.exportChampionship(o.pinned)
    } catch (e) {
      return {
        problem:
          `I can't read the championship this server is set up for (${o.pinned}). ` +
          `That's a champctl problem rather than anything you did — tell an admin. ` +
          `(${e instanceof Error ? e.message : String(e)})`,
      }
    }
    if (!over(championship)) return { championship, championshipId: o.pinned }
    stale = championship
  }

  let live = read ?? (await running(o.reader, o.finished))
  if ("problem" in live) return live
  if (stale && o.pinned && o.untilNextStarts) {
    live = live.filter((l) => events(l.championship).some(eventHasResults))
    if (live.length === 0) return { championship: stale, championshipId: o.pinned }
  }
  if (live.length === 1) {
    const used = live[0] as Running
    if (stale) o.stalePin?.(stale, used)
    return used
  }
  if (live.length === 0) {
    return {
      problem:
        `There's no championship with racing still to come. If a new one is being set up, ` +
        `this'll work once it exists.`,
    }
  }
  const pin = stale
    ? ` The one pinned by discord.livery.championshipId, ${stale.Name ?? o.pinned}, is finished.`
    : ""
  return {
    problem:
      `There are ${live.length} championships running, so I can't tell which one you mean: ` +
      `${live.map((l) => l.championship.Name ?? l.championshipId).join(", ")}.${pin} An admin ` +
      `needs to pin one with discord.livery.championshipId.`,
  }
}

/**
 * Tells the admins about a finished pin the first time it's passed over: every
 * /livery and /incident passes it over until someone edits the profile.
 */
export function tellStalePinOnce(
  tell: (content: string) => void,
): NonNullable<CurrentOptions["stalePin"]> {
  let told = false
  return (pinned, used) => {
    if (told) return
    told = true
    tell(
      `discord.livery.championshipId still pins ${pinned.Name ?? pinned.ID}, which is ` +
        `finished, so /livery is using ${used.championship.Name ?? used.championshipId} ` +
        `instead, and /incident will once that has raced a round. Point the pin at the next ` +
        `season or remove it before that season is set up: with two running, they'll refuse.`,
    )
  }
}
