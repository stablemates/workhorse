import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  classifyDashboardSurface,
  describeDashboardSurface,
  type DashboardSurface,
} from "../spec/compatibility.js";
import { customValidation, customValidationFunctions } from "../spec/custom-validation.js";
import { checkDashboardSpec, routerCustomValidationValues } from "../spec/generate.js";
import { outsideValues, readOutsideValueIndex } from "../spec/outside-values.js";
import { dashboardRouter } from "../src/server/router.js";

/**
 * The request checks that JSON Schema cannot state (SM-2047). A Zod refinement or a `trim` decides
 * whether a host accepts a request, so `governed-surface.json` records each one, and
 * `pnpm dashboard-spec:check` reports a check that an existing field gains or changes.
 */

/** A request whose field `v` is trimmed and then limited to `maximum` characters. */
function trimmedLimit(maximum: number) {
  return describeDashboardSurface(
    {
      procedures: {
        page: {
          mutation: false,
          input: { type: "object", properties: { v: { type: "string", maxLength: maximum } } },
          output: { type: "object" },
        },
      },
    },
    { page: customValidation(z.object({ v: z.string().trim().max(maximum) })) },
  );
}

/** A request whose field `v` has the given schema, with the checks that the schema records. */
function fieldSurface(schema: z.ZodType, values: Record<string, string> = {}) {
  return describeDashboardSurface(
    {
      procedures: {
        page: {
          mutation: false,
          input: { type: "object", properties: { v: { type: "string" } } },
          output: { type: "object" },
        },
      },
    },
    { page: customValidation(z.object({ v: schema })) },
    { page: values },
  );
}

describe("the request checks that JSON Schema cannot state", () => {
  // The first read of the router builds a TypeScript program of the server source. That takes
  // seconds on a loaded CI host, so it runs once here, with its own time limit.
  beforeAll(() => {
    routerCustomValidationValues();
  }, 120_000);

  // A test below changes the input schema of a procedure. A timed-out test can still be waiting
  // when the next test starts, so each schema goes back here, not only in the test.
  const changed = new Map<{ inputSchema: unknown }, unknown>();
  afterEach(() => {
    for (const [procedure, original] of changed) procedure.inputSchema = original;
    changed.clear();
  });

  it("records a refinement the same way whatever its layout and literals", () => {
    const spaced = customValidation(
      z.object({ name: z.string().refine((value) => value.length <= 1_000 && value !== void 0) }),
    );
    const compact = customValidation(
      z.object({ name: z.string().refine((value) => value.length <= 1e3 && value !== undefined) }),
    );
    expect(spaced).toEqual(compact);
    expect(spaced).toEqual({
      name: ["custom ( value => value . length <= 1000 && value !== undefined ) ;"],
    });
  });

  it("keeps each character of a string and a regular expression", () => {
    expect(customValidation(z.string().refine((value) => value !== "a b"))).not.toEqual(
      customValidation(z.string().refine((value) => value !== "ab")),
    );
    expect(customValidation(z.string().refine((value) => !/a b/.test(value)))).not.toEqual(
      customValidation(z.string().refine((value) => !/ab/.test(value))),
    );
    expect(customValidation(z.string().refine((value) => value !== ";}"))).not.toEqual(
      customValidation(z.string().refine((value) => value !== "}")),
    );
  });

  it("records the condition that decides whether a refinement runs", () => {
    const never = customValidation(
      z.string().refine((value) => value.length <= 1, { when: () => false }),
    );
    const always = customValidation(
      z.string().refine((value) => value.length <= 1, { when: () => true }),
    );
    expect(never).not.toEqual(always);
  });

  it("records the function of a transform, which can refuse a value", () => {
    const refusing = customValidation(
      z.object({
        reason: z.string().transform((value, context) => {
          if (value.length > 1) context.addIssue({ code: "custom", message: "long" });
          return value;
        }),
      }),
    );
    expect(refusing.reason?.[0]).toContain("transform ( ( value , context ) =>");
  });

  it("keeps the raw text of a tagged template", () => {
    expect(customValidation(z.string().refine((value) => value !== String.raw`\n`))).not.toEqual(
      customValidation(
        z.string().refine(
          (value) =>
            value !==
            String.raw`
`,
        ),
      ),
    );
  });

  it("keeps the order of a normalization and the checks around it", () => {
    const trimFirst = customValidation(z.object({ reason: z.string().trim().min(1).max(10) }));
    const trimLast = customValidation(z.object({ reason: z.string().min(1).max(10).trim() }));
    expect(trimFirst.reason?.[0]).toContain("overwrite");
    expect(trimLast.reason?.at(-1)).toContain("overwrite");
  });

  it("accepts a looser length limit after an unchanged trim", () => {
    expect(classifyDashboardSurface(trimmedLimit(1), trimmedLimit(2))).toEqual([]);
    expect(
      classifyDashboardSurface(trimmedLimit(2), trimmedLimit(1)).map((f) => f.classification),
    ).toContain("breaking");
  });

  it("leaves out a field whose checks JSON Schema states", () => {
    expect(customValidation(z.object({ page: z.number().int().min(1).max(100) }))).toEqual({});
  });

  it("reads the function of a superRefine on the request", () => {
    const schema = z.object({ start: z.number() }).superRefine((input, context) => {
      if (input.start < 0) context.addIssue({ code: "custom", message: "negative" });
    });
    expect(customValidation(schema)["(request)"]?.[0]).toContain('message : "negative"');
  });

  it("fails the check when the router tightens a refinement", async () => {
    const procedure = dashboardRouter.dashboard.setWorkerPaused["~orpc"];
    const original = procedure.inputSchema;
    changed.set(procedure, original);
    const audit = original.shape.audit;
    const tightened = original.extend({
      audit: audit.extend({
        requestId: audit.shape.requestId.refine(
          (value) => new TextEncoder().encode(value).length <= 128,
        ),
      }),
    });
    expect(
      tightened.safeParse({
        workerId: "worker",
        paused: true,
        audit: { actor: "a", reason: "r", requestId: "x".repeat(129) },
      }).success,
    ).toBe(false);

    expect((await checkDashboardSpec()).findings).toEqual([]);
    try {
      procedure.inputSchema = tightened;
      const { findings } = await checkDashboardSpec();
      expect(findings.map((finding) => [finding.classification, finding.subject])).toEqual([
        ["unproven", "request field setWorkerPaused.audit.requestId"],
      ]);
      expect(findings[0]?.change).toContain("encode ( value ) . length <= 128");
    } finally {
      procedure.inputSchema = original;
    }
  });

  it("fails the check when the router moves a trim after a length limit", async () => {
    const procedure = dashboardRouter.dashboard.setWorkerPaused["~orpc"];
    const original = procedure.inputSchema;
    changed.set(procedure, original);
    const audit = original.shape.audit;
    const moved = original.extend({
      audit: audit.extend({ reason: z.string().min(1).max(2_000).trim() }),
    });
    const spaces = { workerId: "w", paused: true, audit: { actor: "a", requestId: "r" } };
    const reason = `${" ".repeat(2_000)}r`;
    expect(original.safeParse({ ...spaces, audit: { ...spaces.audit, reason } }).success).toBe(
      true,
    );
    expect(moved.safeParse({ ...spaces, audit: { ...spaces.audit, reason } }).success).toBe(false);
    try {
      procedure.inputSchema = moved;
      const { findings } = await checkDashboardSpec();
      expect(findings.map((finding) => finding.subject)).toEqual([
        "request field setWorkerPaused.audit.reason",
      ]);
    } finally {
      procedure.inputSchema = original;
    }
  });

  it("fails the check when the router adds a transform that refuses a request", async () => {
    const procedure = dashboardRouter.dashboard.setWorkerPaused["~orpc"];
    const original = procedure.inputSchema;
    changed.set(procedure, original);
    const audit = original.shape.audit;
    const refusing = original.extend({
      audit: audit.extend({
        reason: audit.shape.reason.transform((value, context) => {
          if (value.length > 1) context.addIssue({ code: "custom", message: "long" });
          return value;
        }),
      }),
    });
    const request = {
      workerId: "w",
      paused: true,
      audit: { actor: "a", reason: "abc", requestId: "r" },
    };
    expect(original.safeParse(request).success).toBe(true);
    expect(refusing.safeParse(request).success).toBe(false);
    try {
      procedure.inputSchema = refusing;
      const { findings } = await checkDashboardSpec();
      expect(findings.map((finding) => finding.subject)).toEqual([
        "request field setWorkerPaused.audit.reason",
      ]);
    } finally {
      procedure.inputSchema = original;
    }
  });
});

describe("a check that accepts each value (SM-2053)", () => {
  it("accepts a new minimum length of 0 after a trim", () => {
    expect(
      classifyDashboardSurface(
        fieldSurface(z.string().trim()),
        fieldSurface(z.string().trim().min(0)),
      ),
    ).toEqual([]);
  });

  it("accepts a new regular expression that matches each string after a trim", () => {
    expect(
      classifyDashboardSurface(
        fieldSurface(z.string().trim()),
        fieldSurface(z.string().trim().regex(/^/)),
      ),
    ).toEqual([]);
  });

  it("still reports a new minimum length of 1 after a trim", () => {
    expect(
      classifyDashboardSurface(
        fieldSurface(z.string().trim()),
        fieldSurface(z.string().trim().min(1)),
      ).map((finding) => finding.classification),
    ).toEqual(["unproven"]);
  });
});

describe("the when of a stated check (SM-2053)", () => {
  it("leaves out the when that Zod gives a length or size check", () => {
    expect(customValidation(z.object({ v: z.string().min(1).max(3) }))).toEqual({});
    expect(customValidation(z.object({ v: z.array(z.string()).min(1) }))).toEqual({});
  });

  it("records a when that the router gives a length check", () => {
    const conditional = customValidation(
      z.object({ v: z.string().min(3, { when: (payload) => payload.value !== "" }) }),
    );
    expect(conditional.v).toEqual([
      'min_length {"minimum":3} when ( payload => payload . value !== "" ) ;',
    ]);
  });

  it("reports a when that a change takes away from a length check", () => {
    // SM-2053, Greptile: without its `when`, the check has no entry, and JSON Schema keeps its bound.
    const findings = classifyDashboardSurface(
      fieldSurface(z.string().min(3, { when: () => false })),
      fieldSurface(z.string().min(3)),
    );
    expect(findings.map((finding) => [finding.classification, finding.subject])).toEqual([
      ["unproven", "request field page.v"],
    ]);
  });

  it("accepts a refinement with a when that a change takes away entirely", () => {
    expect(
      classifyDashboardSurface(
        fieldSurface(z.string().refine((value) => value !== "x", { when: () => true })),
        fieldSurface(z.string()),
      ),
    ).toEqual([]);
  });

  it("reports a when that a change gives to a length check", () => {
    const findings = classifyDashboardSurface(
      fieldSurface(z.string().trim().min(3)),
      fieldSurface(
        z
          .string()
          .trim()
          .min(3, { when: () => false }),
      ),
    );
    expect(findings.map((finding) => [finding.classification, finding.subject])).toEqual([
      ["unproven", "request field page.v"],
    ]);
  });
});

/** Write a server source into a new directory and read its index. */
async function indexOf(files: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), "workhorse-outside-values-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(directory, name), text);
    }
    return readOutsideValueIndex(join(directory, "router.ts"), directory, undefined, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A surface whose check reads `parseInt`, with the values that the record holds. */
function parseIntSurface(values?: Record<string, string>): DashboardSurface {
  return {
    formatVersion: 1,
    recordsValidationBounds: true,
    recordsOutsideValues: true,
    procedures: {
      page: {
        mutation: false,
        customValidation: { v: ["custom ( value => parseInt ( value ) <= 10 ) ;"] },
        ...(values === undefined ? {} : { customValidationValues: values }),
        request: { v: { type: "string", required: false } },
        response: {},
      },
    },
  };
}

/** A router that reads `LIMITS.max` in a check, with one more statement. */
function limitsSource(change: string) {
  return indexOf({
    "router.ts":
      `const LIMITS = { max: 64 };\n${change}\n` +
      "export const check = (value: string) => value.length <= LIMITS.max;\n",
  });
}

describe("the values that a check reads from outside its function (SM-2053)", () => {
  const router =
    'import { LIMIT } from "./limits.js";\n' +
    "export const check = (value: string) => value.length <= LIMIT * 2;\n";
  // The same function at run time. Its text names LIMIT, as the compiled router does.
  const LIMIT = 0;
  const check = (value: string) => value.length <= LIMIT * 2;

  it("records a const that another module declares", async () => {
    const index = await indexOf({ "router.ts": router, "limits.ts": "export const LIMIT = 64;\n" });
    expect(outsideValues([check], index)).toEqual({ LIMIT: "const LIMIT = 64 ;" });
  });

  it("records each value that a recorded value reads in turn", async () => {
    const index = await indexOf({
      "router.ts": router,
      "limits.ts": "const BASE = 8;\nexport const LIMIT = BASE * 8;\n",
    });
    expect(outsideValues([check], index)).toEqual({
      BASE: "const BASE = 8 ;",
      LIMIT: "const LIMIT = BASE * 8 ;",
    });
  });

  it("reports a changed value as a change that it cannot prove", async () => {
    const before = outsideValues(
      [check],
      await indexOf({ "router.ts": router, "limits.ts": "export const LIMIT = 64;\n" }),
    );
    const after = outsideValues(
      [check],
      await indexOf({ "router.ts": router, "limits.ts": "export const LIMIT = 32;\n" }),
    );
    const schema = z.string().refine(check);
    const findings = classifyDashboardSurface(
      fieldSurface(schema, before),
      fieldSurface(schema, after),
    );
    expect(findings.map((finding) => [finding.classification, finding.subject])).toEqual([
      ["unproven", "request of page"],
    ]);
    expect(findings[0]?.change).toContain("value LIMIT that a check reads changed");
  });

  it("stops on a value that can change at run time", async () => {
    const index = await indexOf({ "router.ts": router, "limits.ts": "export let LIMIT = 64;\n" });
    expect(() => outsideValues([check], index)).toThrow(
      /reads LIMIT, which is not a const.*not a judged break of dashboard\/v1.*"Known limits" in api\/README\.md/s,
    );
  });

  it("stops on a function that reads an outside name and has no source", async () => {
    const index = await indexOf({ "router.ts": "export const other = 1;\n" });
    expect(() => outsideValues([check], index)).toThrow(
      /reads LIMIT from outside its function.*not a judged break of dashboard\/v1/s,
    );
  });

  it("reads an imported name that a CommonJS compiler writes through its module", async () => {
    const index = await indexOf({ "router.ts": router, "limits.ts": "export const LIMIT = 64;\n" });
    const compiled: unknown = new Function(
      "return (value) => value.length <= import_limits.LIMIT * 2",
    )();
    expect(outsideValues([compiled], index)).toEqual({ LIMIT: "const LIMIT = 64 ;" });
  });

  it("stops on a const whose parts the source writes after its declaration", async () => {
    const index = await indexOf({
      "router.ts":
        'import { LIMITS } from "./limits.js";\n' +
        "export const check = (value: string) => value.length <= LIMITS.max;\n",
      "limits.ts": "export const LIMITS = { max: 64 };\nLIMITS.max = 2;\n",
    });
    const readsLimits: unknown = new Function("return (value) => value.length <= LIMITS.max")();
    expect(() => outsideValues([readsLimits], index)).toThrow(
      "reads LIMITS, and the source writes a part of it after its declaration",
    );
  });

  it("records a const that another const names directly", async () => {
    const index = await indexOf({
      "router.ts": router,
      "limits.ts": "const BASE = 64;\nexport const LIMIT = BASE;\n",
    });
    expect(outsideValues([check], index)).toEqual({
      BASE: "const BASE = 64 ;",
      LIMIT: "const LIMIT = BASE ;",
    });
  });

  it("stops on a const that the source changes through another name or a pattern", async () => {
    const readsLimits: unknown = new Function("return (value) => value.length <= LIMITS.max")();
    expect(outsideValues([readsLimits], await limitsSource(""))).toEqual({
      LIMITS: "const LIMITS = { max : 64 } ;",
    });
    await expect(
      limitsSource("const copy = LIMITS;\ncopy.max = 2;").then((index) =>
        outsideValues([readsLimits], index),
      ),
    ).rejects.toThrow("gives it a new name or place after its declaration");
    await expect(
      limitsSource("({ max: LIMITS.max } = { max: 2 });").then((index) =>
        outsideValues([readsLimits], index),
      ),
    ).rejects.toThrow("writes a part of it after its declaration");
  });

  it("stops on a part of a const that the source gives a new name", async () => {
    const readsNested: unknown = new Function(
      "return (value) => value.length <= LIMITS.nested.max",
    )();
    const index = await indexOf({
      "router.ts":
        "const LIMITS = { nested: { max: 64 } };\nconst part = LIMITS.nested;\npart.max = 2;\n" +
        "export const check = (value: string) => value.length <= LIMITS.nested.max;\n",
    });
    expect(() => outsideValues([readsNested], index)).toThrow(
      "reads LIMITS, and the source gives a part of it a new name or place after its declaration",
    );
  });

  it("reports a value that a check still names and that the record lost", () => {
    // A local `parseInt` went away, so the unchanged check now reads the global one.
    const findings = classifyDashboardSurface(
      parseIntSurface({ parseInt: "const parseInt = ( _value ) => 0 ;" }),
      parseIntSurface(),
    );
    expect(findings.map((finding) => [finding.classification, finding.change])).toEqual([
      ["unproven", expect.stringContaining("value parseInt that a check reads changed")],
    ]);
  });

  it("reports a new value under a name that a promised check already read", () => {
    // A new local `parseInt` takes the place of the global one, and the check does not change.
    const findings = classifyDashboardSurface(
      parseIntSurface(),
      parseIntSurface({ parseInt: "const parseInt = ( _value ) => 11 ;" }),
    );
    expect(findings.map((finding) => [finding.classification, finding.change])).toEqual([
      ["unproven", expect.stringContaining("value parseInt that a check reads changed")],
    ]);
  });

  it("accepts each value as new in a promise that predates the record of values", () => {
    const { recordsOutsideValues: _flag, ...older } = parseIntSurface();
    expect(
      classifyDashboardSurface(
        older,
        parseIntSurface({ parseInt: "const parseInt = ( _value ) => 11 ;" }),
      ),
    ).toEqual([]);
  });

  it("leaves out a value whose checks went away", () => {
    const before = fieldSurface(
      z.string().refine((value) => value !== "x"),
      {
        LIMIT: "const LIMIT = 64 ;",
      },
    );
    const after = fieldSurface(z.string().refine((value) => value !== "x"));
    expect(classifyDashboardSurface(before, after)).toEqual([]);
  });

  it("stops on a write through a renamed import or a namespace import", async () => {
    const readsLimits: unknown = new Function("return (value) => value.length <= LIMITS.max")();
    const limitsRouter =
      'import { LIMITS } from "./limits.js";\n' +
      "export const check = (value: string) => value.length <= LIMITS.max;\n";
    for (const writer of [
      'import { LIMITS as L } from "./limits.js";\nL.max = 2;\n',
      'import { LIMITS as L } from "./limits.js";\n({ max: L.max } = { max: 2 });\n',
      'import * as limits from "./limits.js";\nlimits.LIMITS.max = 2;\n',
      // SM-2053, Greptile: brackets and parentheses must not hide a write.
      'import * as limits from "./limits.js";\nlimits["LIMITS"].max = 2;\n',
      'import { LIMITS as L } from "./limits.js";\ndelete (L.max);\n',
      'import { LIMITS as L } from "./limits.js";\n(L.max)++;\n',
      // SM-2053, Greptile: a default import names the value too.
      'import L from "./limits.js";\nL.max = 2;\n',
    ]) {
      const index = await indexOf({
        "router.ts": `import "./writer.js";\n${limitsRouter}`,
        "limits.ts": "export const LIMITS = { max: 64 };\nexport default LIMITS;\n",
        "writer.ts": writer,
      });
      expect(() => outsideValues([readsLimits], index)).toThrow(
        "writes a part of it after its declaration",
      );
    }
  });

  it("stops on a write in a server module that the router does not import", async () => {
    // SM-2053, Greptile: the module that starts the host can write a value that a check reads.
    const readsLimits: unknown = new Function("return (value) => value.length <= LIMITS.max")();
    const index = await indexOf({
      "router.ts":
        'import { LIMITS } from "./limits.js";\n' +
        "export const check = (value: string) => value.length <= LIMITS.max;\n",
      "limits.ts": "export const LIMITS = { max: 64 };\n",
      "start.ts": 'import { LIMITS } from "./limits.js";\nLIMITS.max = 2;\n',
    });
    expect(() => outsideValues([readsLimits], index)).toThrow(
      "writes a part of it after its declaration",
    );
  });

  it("reads a re-export and a default export as no change of the value", async () => {
    const readsLimits: unknown = new Function("return (value) => value.length <= LIMITS.max")();
    const index = await indexOf({
      "router.ts":
        'import "./reader.js";\nexport { LIMITS as L } from "./limits.js";\n' +
        'import { LIMITS } from "./limits.js";\n' +
        "export const check = (value: string) => value.length <= LIMITS.max;\n",
      "limits.ts": "export const LIMITS = { max: 64 };\nexport default LIMITS;\n",
      "reader.ts": 'import L from "./limits.js";\nexport const read = () => L.max;\n',
    });
    expect(outsideValues([readsLimits], index)).toEqual({
      LIMITS: "const LIMITS = { max : 64 } ;",
    });
  });

  it("reports a new import behind an unchanged name", async () => {
    const readsBound: unknown = new Function("return (value) => value.length <= BOUND")();
    const values = async (imported: string) =>
      outsideValues(
        [readsBound],
        await indexOf({
          "router.ts":
            `import { ${imported} as SOURCE } from "./limits.js";\nconst BOUND = SOURCE;\n` +
            "export const check = (value: string) => value.length <= BOUND;\n",
          "limits.ts": "export const LARGE = 64;\nexport const SMALL = 2;\n",
        }),
      );
    const schema = z.string().refine(() => true);
    const findings = classifyDashboardSurface(
      fieldSurface(schema, await values("LARGE")),
      fieldSurface(schema, await values("SMALL")),
    );
    expect(findings.map((finding) => finding.change)).toEqual([
      expect.stringContaining("value SOURCE that a check reads changed"),
    ]);
  });

  it("reads a function declaration and a renamed import", async () => {
    const declared = await indexOf({
      "router.ts":
        "const URL = { max: 64 };\nexport function check(value: string) {\n  return value.length <= URL.max;\n}\n",
    });
    const named: unknown = new Function(
      "return function check(value) {\n  return value.length <= URL.max;\n}",
    )();
    expect(outsideValues([named], declared)).toEqual({ URL: "const URL = { max : 64 } ;" });
    const renamed = await indexOf({
      "router.ts":
        'import { LIMIT as MAX } from "./limits.js";\nexport const check = (value: string) => value.length <= MAX;\n',
      "limits.ts": "export const LIMIT = 64;\n",
    });
    for (const text of ["value.length <= MAX", "value.length <= import_limits.LIMIT"]) {
      const compiled: unknown = new Function(`return (value) => ${text}`)();
      expect(outsideValues([compiled], renamed)).toEqual({ MAX: "const LIMIT = 64 ;" });
    }
  });

  it("records a const that has the name of a global", async () => {
    const index = await indexOf({
      "router.ts":
        "const URL = { max: 64 };\n" +
        "export const check = (value: string) => value.length <= URL.max;\n",
    });
    const readsUrl: unknown = new Function("return (value) => value.length <= URL.max")();
    expect(outsideValues([readsUrl], index)).toEqual({ URL: "const URL = { max : 64 } ;" });
  });

  it("needs no source for a function that reads no outside name", async () => {
    const index = await indexOf({ "router.ts": "export const other = 1;\n" });
    expect(outsideValues([(value: string) => value.trim()], index)).toEqual({});
  });

  it("records the encoder that the audit request ID check reads", () => {
    expect(routerCustomValidationValues().setWorkerPaused).toEqual({
      utf8: "const utf8 = new TextEncoder ( ) ;",
    });
    expect(
      customValidationFunctions(z.object({ v: z.string().refine((value) => value !== "") })),
    ).toHaveLength(1);
  });
});
