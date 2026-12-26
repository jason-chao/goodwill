// The gate every signed-in request passes before any page is made. It is the only place that decides
// whether a person may have what they asked for, and it decides from the address alone, so a page added
// later is covered without anyone remembering to protect it:
//
//   /                          anyone signed in (the page lists only their own sites)
//   /sites/<id> and below      the site must exist AND be theirs: as a viewer, unless the address is
//                              under .../setup (a manager) or .../setup/people (an administrator)
//   everything else            administrators only: /settings and below, and any address not named here
//
// Whoever may not have a page gets the ordinary "not found" page, exactly as for a site or an address
// that does not exist, so that nothing is learnt about what there is.
import type { Context, MiddlewareHandler } from "hono";
import type { User } from "../core/access.ts";
import { atLeast, levelOf, type Standing } from "../core/people.ts";
import type { Sites } from "../core/sites.ts";
import type { Config, Site } from "../core/types.ts";
import { problem } from "./routes.ts";

/** What the gate leaves for the pages: the person, their sites, and on a site's pages the site and what they are to it. */
export type Env = { Variables: { user: User; sites: Site[]; site?: Site; level?: Standing } };

export type Need =
  | { for: "anyone" }
  | { for: "admin" }
  /** id is null when the address names no site that could exist. */
  | { for: "site"; id: number | null; need: Standing };

/** What an address asks of whoever requests it. */
export function needOf(path: string): Need {
  if (path === "/") return { for: "anyone" };
  const m = /^\/sites\/([^/]*)(?:\/(.*))?$/.exec(path);
  if (!m) return { for: "admin" };
  const id = /^[1-9][0-9]{0,15}$/.test(m[1]!) ? Number(m[1]) : null, rest = m[2] ?? "";
  const under = (part: string) => rest === part || rest.startsWith(part + "/");
  return { for: "site", id, need: under("setup/people") ? "admin" : under("setup") ? "manager" : "viewer" };
}

export function gate(deps: { sites: Sites; config: Config }): MiddlewareHandler<Env> {
  return async (c, next) => {
    const user = c.get("user") as User | undefined;
    const refuse = () => problem(c as unknown as Context, "notfound", deps.config);
    if (!user) return refuse();
    const need = needOf(c.req.path);
    if (need.for === "admin") {
      if (user.admin !== true) return refuse();
      c.set("sites", []);
      return next();
    }
    // Only the sites this person may see leave here: the row of sites on every page is made from them.
    const mine = (await deps.sites.list()).filter((s) => levelOf(user, s.id) !== null);
    c.set("sites", mine);
    if (need.for === "site") {
      const site = need.id === null ? undefined : mine.find((s) => s.id === need.id);
      const level = site ? levelOf(user, site.id) : null;
      if (!site || !atLeast(level, need.need)) return refuse();
      c.set("site", site);
      c.set("level", level!);
    }
    return next();
  };
}
