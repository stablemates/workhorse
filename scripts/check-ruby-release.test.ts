import { describe, expect, it } from "vitest";

import {
  consumerEnvironment,
  consumerTaskId,
  packagedFileProblems,
  scratchDatabaseName,
} from "./check-ruby-release.js";
import { classifyTestDatabase, testFamilyRoots } from "./test-database-sweep.js";

const carried = [
  "lib/stablemates/workhorse.rb",
  "lib/stablemates/workhorse/version.rb",
  "CHANGELOG.md",
  "LICENSE",
  "NOTICE",
  "README.md",
];

describe("the packaged Ruby gem", () => {
  it("accepts an archive that carries the library and its documents", () => {
    expect(packagedFileProblems(carried)).toEqual([]);
  });

  it("names a required file the archive lacks", () => {
    expect(packagedFileProblems(carried.filter((file) => file !== "CHANGELOG.md"))).toEqual([
      "the gem does not carry CHANGELOG.md",
    ]);
  });

  it("refuses files that belong to the checkout", () => {
    expect(packagedFileProblems([...carried, "spec/queue_spec.rb"])).toEqual([
      "the gem carries spec/queue_spec.rb, which belongs to the checkout",
    ]);
  });
});

describe("the release consumer", () => {
  it("drops the checkout's Bundler and gem settings and isolates the gem home", () => {
    const environment = consumerEnvironment(
      {
        PATH: "/usr/bin",
        BUNDLE_GEMFILE: "/checkout/ruby/Gemfile",
        BUNDLER_VERSION: "2.6.9",
        GEM_PATH: "/checkout/gems",
        RUBYOPT: "-rbundler/setup",
        RUBYLIB: "/checkout/ruby/lib",
      },
      "/tmp/gems",
    );
    expect(environment).toEqual({
      PATH: "/usr/bin",
      GEM_HOME: "/tmp/gems",
      GEM_PATH: "/tmp/gems",
      GEM_SPEC_CACHE: "/tmp/gems",
      WORKHORSE_LOG_LEVEL: "info",
    });
  });

  it("sets WORKHORSE_LOG_LEVEL=info over an outer value", () => {
    for (const outer of ["warn", "off", "verbose"]) {
      const environment = consumerEnvironment({ WORKHORSE_LOG_LEVEL: outer }, "/tmp/gems");
      expect(environment.WORKHORSE_LOG_LEVEL).toBe("info");
    }
  });

  it("reads the task ID from the last line after the worker's JSON records", () => {
    const id = "e89675d3-d28e-497c-97c6-5bec8f4a2ce5";
    const record = JSON.stringify({
      eventName: "workhorse.task.execution_finished",
      attributes: { "workhorse.task.id": id },
      scope: { name: "workhorse" },
    });
    const debug = JSON.stringify({
      eventName: "workhorse.worker.started",
      attributes: {},
      scope: { name: "workhorse" },
    });
    expect(consumerTaskId(`${debug}\n${record}\n${id}\n`)).toBe(id);
  });

  it("refuses output without the execution_finished line of the task", () => {
    const id = "e89675d3-d28e-497c-97c6-5bec8f4a2ce5";
    const other = JSON.stringify({
      eventName: "workhorse.task.execution_finished",
      attributes: { "workhorse.task.id": "00000000-0000-0000-0000-000000000000" },
      scope: { name: "workhorse" },
    });
    expect(() => consumerTaskId(`${id}\n`)).toThrow(/no workhorse.task.execution_finished/);
    expect(() => consumerTaskId(`${other}\n${id}\n`)).toThrow(
      /no workhorse.task.execution_finished/,
    );
  });

  it("refuses a line that is not a JSON record before the task ID", () => {
    const id = "e89675d3-d28e-497c-97c6-5bec8f4a2ce5";
    const record = JSON.stringify({
      eventName: "workhorse.task.execution_finished",
      attributes: { "workhorse.task.id": id },
      scope: { name: "workhorse" },
    });
    expect(() => consumerTaskId(`unexpected non-log stdout\n${record}\n${id}\n`)).toThrow(
      /not a JSON record/,
    );
    expect(() => consumerTaskId(`${record}\nnot an id\n`)).toThrow(/not a task ID/);
    expect(() => consumerTaskId(`{"unrelated":true}\n${record}\n${id}\n`)).toThrow(
      /not a Workhorse record/,
    );
    expect(consumerTaskId(`${record}\r\n${id}\r\n`)).toBe(id);
  });

  it("names a scratch database that pnpm db:sweep can drop", () => {
    const source = "workhorse_test_eagleanton_sm_903_ruby_r_82d1";
    const scratch = scratchDatabaseName(source, 4242);
    expect(scratch.length).toBeLessThanOrEqual(63);
    expect(
      classifyTestDatabase(scratch, {
        protectedNames: new Set([source]),
        familyRoots: testFamilyRoots([source]),
        liveTemplates: new Set(),
      }),
    ).toEqual({ kind: "scratch", retired: true });
  });
});
