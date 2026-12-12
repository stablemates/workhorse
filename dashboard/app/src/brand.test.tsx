import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MantineProvider } from "@mantine/core";
import { WorkhorseBrand, WorkhorseVersion } from "./brand.js";
import { subscribeWinterMark, winterMarkAt } from "./winter-mark.js";

describe("winter mark", () => {
  it.each([
    ["2026-12-12T00:00:00Z", "comet"],
    ["2026-12-12T23:59:59.999Z", "comet"],
    ["2026-12-12T19:00:00-05:00", "northern-lights"],
    ["2026-12-14T00:00:00Z", "comet"],
    ["2026-12-31T23:59:59.999Z", "northern-lights"],
    ["2027-01-01T00:00:00Z", "comet"],
    ["2027-01-05T23:59:59.999Z", "comet"],
  ])("uses the same design for both themes and the icon at %s", (time, design) => {
    const mark = winterMarkAt(Date.parse(time));
    expect(mark?.light).toContain(`workhorse-${design}-on-light.svg`);
    expect(mark?.dark).toContain(`workhorse-${design}-on-dark.svg`);
    expect(mark?.icon).toContain(`workhorse-${design}.png`);
  });

  it.each(["2026-12-11T23:59:59.999Z", "2027-01-06T00:00:00Z", "2027-12-12T00:00:00Z"])(
    "uses the regular mark outside this winter at %s",
    (time) => expect(winterMarkAt(Date.parse(time))).toBeNull(),
  );
});

describe("winter mark on an open page", () => {
  afterEach(() => vi.useRealTimers());

  it("updates at each UTC midnight and stops on 6 January", () => {
    vi.useFakeTimers({ now: Date.parse("2027-01-04T23:59:59.999Z") });
    const readMark = vi.fn<() => string | null>(() => winterMarkAt(Date.now())?.icon ?? null);
    const unsubscribe = subscribeWinterMark(readMark, new EventTarget());

    vi.advanceTimersByTime(1);
    expect(readMark).toHaveLastReturnedWith(expect.stringContaining("workhorse-comet.png"));
    vi.advanceTimersByTime(86_399_999);
    expect(readMark).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(readMark).toHaveLastReturnedWith(null);
    expect(vi.getTimerCount()).toBe(0);
    unsubscribe();
  });

  it("catches up after a suspended tab resumes and removes both updates on unmount", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T12:00:00Z") });
    const browserDocument = new EventTarget();
    const readMark = vi.fn<() => string | null>(() => winterMarkAt(Date.now())?.icon ?? null);
    const unsubscribe = subscribeWinterMark(readMark, browserDocument);

    vi.setSystemTime(new Date("2026-12-13T23:59:59.999Z"));
    browserDocument.dispatchEvent(new Event("visibilitychange"));
    expect(readMark).toHaveLastReturnedWith(
      expect.stringContaining("workhorse-northern-lights.png"),
    );
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(readMark).toHaveBeenCalledTimes(2);

    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
    browserDocument.dispatchEvent(new Event("visibilitychange"));
    expect(readMark).toHaveBeenCalledTimes(2);
  });
});

describe("WorkhorseBrand", () => {
  it("does not include the Workhorse version", () => {
    const html = renderToStaticMarkup(
      <MantineProvider>
        <WorkhorseBrand />
      </MantineProvider>,
    );

    expect(html).not.toContain("Workhorse version");
  });
});

describe("WorkhorseVersion", () => {
  it("shows the current version and no stability label", () => {
    const html = renderToStaticMarkup(
      <MantineProvider>
        <WorkhorseVersion version="9.8.7" />
      </MantineProvider>,
    );

    expect(html).toContain('aria-label="Workhorse version 9.8.7"');
    expect(html).toContain("v9.8.7");
    expect(html).not.toContain("Public beta");
    expect(html).not.toContain("inside a major line a migration only adds");
  });

  it("links the source revision beside the version when the build names one", () => {
    const revision = "8d94d3fd0123456789abcdef0123456789abcdef";
    const html = renderToStaticMarkup(
      <MantineProvider>
        <WorkhorseVersion version="9.8.7" revision={revision} />
      </MantineProvider>,
    );

    expect(html).toContain('aria-label="Workhorse version 9.8.7"');
    expect(html).toContain(`href="https://github.com/stablemates/workhorse/commit/${revision}"`);
    expect(html).toContain(`aria-label="Workhorse revision ${revision}"`);
    expect(html).toContain(">8d94d3f</a>");
  });

  it("shows no revision for a published release", () => {
    const html = renderToStaticMarkup(
      <MantineProvider>
        <WorkhorseVersion version="9.8.7" />
      </MantineProvider>,
    );

    expect(html).not.toContain("Workhorse revision");
    expect(html).not.toContain("/commit/");
  });

  it("omits the version when a direct React consumer does not supply one", () => {
    const html = renderToStaticMarkup(
      <MantineProvider>
        <WorkhorseVersion />
      </MantineProvider>,
    );

    expect(html).not.toContain("Public beta");
    expect(html).not.toContain("Workhorse version");
  });
});
