import { describe, expect, it } from "vitest";
import { DEVELOPER_PARAMS, PageParams } from "./page-params.ts";
import { ServerList } from "./server-list.ts";

describe("PageParams", () => {
  it("drops the developer parameters from a published page and reports them", () => {
    const search = new URLSearchParams("server=https://evil.test&assets=https://evil.test/assets/&ui&physics&audio&offline&prefab=x.prefab&scene=y.scene&lang=de&demo=1&bench=ships&install=0");
    const { params, ignored } = PageParams.filter(search, { developer: false });
    for (const key of DEVELOPER_PARAMS)
      expect(params.has(key), key).toBe(false);

    expect(ignored).toEqual([...DEVELOPER_PARAMS]);
    // Player-facing parameters stay.
    expect(params.get("lang")).toBe("de");
    expect(params.get("demo")).toBe("1");
    expect(params.get("bench")).toBe("ships");
    expect(params.get("install")).toBe("0");
    // The page's own search is untouched.
    expect(search.get("server")).toBe("https://evil.test");
  });

  it("keeps everything on a developer page or build", () => {
    const search = new URLSearchParams("server=http://127.0.0.1:7801&assets=/assets/&ui");
    const { params, ignored } = PageParams.filter(search, { developer: true });
    expect(ignored).toEqual([]);
    expect(params.get("server")).toBe("http://127.0.0.1:7801");
    expect(params.has("ui")).toBe(true);
  });

  it("reports nothing when a published page carries no developer parameter", () => {
    const { params, ignored } = PageParams.filter(new URLSearchParams("lang=fr"), { developer: false });
    expect(ignored).toEqual([]);
    expect(params.get("lang")).toBe("fr");
  });

  it("keeps a crafted ?server= link from adding a host the published build did not ship with", () => {
    const project = { json: { ServerList: { PublishedServers: ["https://game.vastmmo.test"] } } } as unknown as Parameters<typeof ServerList.addresses>[0];
    const crafted = new URLSearchParams("server=https://evil.test");
    const { params } = PageParams.filter(crafted, { developer: false });
    const published = ServerList.addresses(project, params, "play.vastmmo.test", [], { published: true, secure: true });
    expect(published).toEqual(["https://game.vastmmo.test"]);
    // The same link on a developer build lists the override first, as before.
    const developer = ServerList.addresses(project, PageParams.filter(crafted, { developer: true }).params, "play.vastmmo.test", [], { published: true, secure: true });
    expect(developer).toEqual(["https://evil.test", "https://game.vastmmo.test"]);
  });
});
