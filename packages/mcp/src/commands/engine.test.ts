/** The engine against real headless Chromium (`LaunchedBackend`) and the fixture pages */
import {
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { openedTabWait, stepLimits } from "@/commands/engine";
import { HIDDEN_TAB_MESSAGE, hiddenTabs } from "@/commands/hidden-tabs";
import { type Harness, startHarness } from "@/commands/testing/harness";
import { createFileAccess } from "@/thin/files";

let h: Harness;
const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const u = (p: string) => h.fixtures.url(p);
/** A new session (so a new tab) per test */
const session = (capabilities: "cdp"[] = []) =>
  h.openSession(undefined, capabilities);

beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h?.close());
afterEach(() => {
  hiddenTabs.forceHidden = false;
  if (h) h.backend.tabOpenedDelayMs = 0;
  openedTabWait.ms = 5_000;
});

describe("output policy", () => {
  it("saves complete HTML and JSON results when reads are larger than the inline cap", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const page = h.backend.pageOf(await currentTabId(s));
    await page.evaluate(() => {
      const large = document.createElement("div");
      large.id = "large-export";
      large.textContent = "x".repeat(100_000);
      document.body.replaceChildren(large);
    });

    const htmlOutput = await h.run(
      s,
      "get html #large-export --outer --path complete.html",
    );
    const html = readFileSync(path.join(h.root, "complete.html"), "utf8");
    expect(htmlOutput).toContain("Saved 100029 bytes to");
    expect(html).toBe(`<div id="large-export">${"x".repeat(100_000)}</div>`);

    const innerOutput = await h.run(
      s,
      "get html #large-export --path inner.html",
    );
    const innerHtml = readFileSync(path.join(h.root, "inner.html"), "utf8");
    expect(innerOutput).toContain("Saved 100000 bytes to");
    expect(innerHtml).toBe("x".repeat(100_000));

    const jsonOutput = await h.run(
      s,
      "eval \"() => ({ value: 'x'.repeat(100000) })\" --path result.json",
    );
    const json = JSON.parse(
      readFileSync(path.join(h.root, "result.json"), "utf8"),
    );
    expect(jsonOutput).toContain("Saved 100012 bytes to");
    expect(json.value).toBe("x".repeat(100_000));

    const rawOutput = await h.run(
      s,
      "eval \"() => '<div>' + 'a'.repeat(50) + '</div>'\" --raw --path raw.html",
    );
    expect(rawOutput).toContain("Saved 61 bytes to");
    expect(readFileSync(path.join(h.root, "raw.html"), "utf8")).toBe(
      `<div>${"a".repeat(50)}</div>`,
    );

    const fileAccess = createFileAccess(async () => [h.root]);
    const saveTestRoot = path.join(h.root, "secure-home");
    const prevHome = process.env.BROWSER_MCP_HOME;
    process.env.BROWSER_MCP_HOME = saveTestRoot;
    h.engine.openSession({
      id: "task-save-secure",
      group: { id: "task-save-secure", name: "task-save-secure" },
      kind: "cli",
      mode: "debugger",
      persistent: false,
      capabilities: [],
      io: {
        async readFile(file) {
          const res = await fileAccess.readFile({ path: file });
          return {
            name: res.name,
            mimeType: res.mimeType,
            buffer: Buffer.from(res.base64, "base64"),
          };
        },
        async writeFile(file, data, opts) {
          const res = await fileAccess.writeFile({
            path: file,
            base64: data.toString("base64"),
            ...opts,
          });
          return res.path;
        },
      },
    });
    try {
      await h.engine.runCommands("task-save-secure", {
        kind: "lines",
        input: `goto ${u("/misc")}`,
      });
      const savePage = h.backend.pageOf(
        h.engine.getSession("task-save-secure")!.currentTabId!,
      );
      await savePage.evaluate(() => {
        const large = document.createElement("div");
        large.id = "large-export";
        large.textContent = "x".repeat(100_000);
        document.body.replaceChildren(large);
      });
      const saved = await h.engine.runCommands("task-save-secure", {
        kind: "argv",
        argv: ["get", "html", "#large-export", "--outer", "--save"],
      });
      expect(saved.ok, saved.error).toBe(true);
      const savedPath = saved.steps[0]!.savedPath!;
      expect(savedPath).toMatch(
        /(browsermcp-outputs-[^/]+|outputs)\/get-[^/]+\.html$/,
      );
      expect(saved.steps[0]?.bytes).toBe(100_029);
      expect(readFileSync(savedPath, "utf8")).toBe(
        `<div id="large-export">${"x".repeat(100_000)}</div>`,
      );
      expect(statSync(path.dirname(savedPath)).mode & 0o777).toBe(0o700);
      expect(statSync(savedPath).mode & 0o777).toBe(0o600);

      // Symlinked private output directory must be rejected when dirMode === 0o700
      const realTarget = path.join(h.root, "real-out");
      const symOut = path.join(h.root, "sym-out");
      symlinkSync(realTarget, symOut);
      await expect(
        fileAccess.writeFile({
          path: path.join(symOut, "x.txt"),
          base64: Buffer.from("secret").toString("base64"),
          exclusive: true,
          mode: 0o600,
          dirMode: 0o700,
        }),
      ).rejects.toThrow(/Unsafe output directory/);
      rmSync(symOut, { force: true });
    } finally {
      if (prevHome === undefined) delete process.env.BROWSER_MCP_HOME;
      else process.env.BROWSER_MCP_HOME = prevHome;
      await h.engine.closeSession("task-save-secure");
    }

    const emptyPath = await h.engine.runCommands(s, {
      kind: "argv",
      argv: ["get", "html", "--path", "   "],
    });
    expect(emptyPath.ok).toBe(false);
    expect(emptyPath.error).toContain("--path takes a non-empty file path");

    const bothFlags = await h.engine.runCommands(s, {
      kind: "argv",
      argv: ["get", "html", "--path", "x.html", "--save"],
    });
    expect(bothFlags.ok).toBe(false);
    expect(bothFlags.error).toContain("either --path <file> or --save");

    const fullCli = await h.engine.runCommands(
      s,
      { kind: "argv", argv: ["get", "html", "#large-export"] },
      { full: true },
    );
    expect(fullCli.ok).toBe(true);
    expect(fullCli.steps[0]?.output?.length).toBe(100_000);
  });

  it("supports get markdown|links|meta|--all|--offset, eval --pretty, console/requests filters, request --body-only, storage keys, and cdp --peek", async () => {
    const s = session(["cdp"]);
    await h.run(s, `goto ${u("/misc")}`);
    const page = h.backend.pageOf(await currentTabId(s));
    await page.evaluate(() => {
      document.title = "Extract Test";
      document.head.insertAdjacentHTML(
        "beforeend",
        '<meta name="description" content="Demo desc"><meta property="og:title" content="OG Title">',
      );
      document.body.innerHTML = `
        <main>
          <h1>Hello World</h1>
          <p>Visit <a href="/docs">Docs</a> and <a href="https://example.org/x">Ext</a></p>
          <ul><li class="item">One</li><li class="item">Two</li><li class="item">Three</li></ul>
          <div id="hidden-box" aria-hidden="true" style="display:none">Hidden</div>
        </main>`;
    });

    const md = await h.run(s, "get markdown");
    expect(md).toContain("# Hello World");
    expect(md).toContain("[Docs](");

    const links = await h.run(s, "get links");
    expect(links).toContain('"text":"Docs"');
    expect(links).toContain("https://example.org/x");

    const meta = await h.run(s, "get meta");
    expect(meta).toContain('"description":"Demo desc"');
    expect(meta).toContain('"title":"OG Title"');

    const allItems = await h.run(s, "get text .item --all --limit 2");
    expect(allItems).toContain('["One","Two"]');

    const sliced = await h.run(s, "get text h1 --offset 6");
    expect(sliced).toContain("World");

    const pretty = await h.run(s, 'eval "() => ({ a: 1 })" --pretty');
    expect(pretty).toContain('{\n  "a": 1\n}');

    // snapshot <hidden target> must error instead of dumping the whole page
    const hiddenSnap = await h.call(s, "snapshot #hidden-box");
    expect(hiddenSnap.isError).toBe(true);
    expect(hiddenSnap.text).toContain("accessibility tree");

    // eval --world isolated with a ref/locator must refuse instead of silently running in MAIN world
    const isolatedRefErr = await h.call(
      s,
      `eval --world isolated "el => el.tagName" getByRole('heading', { name: 'Hello World' })`,
    );
    expect(isolatedRefErr.isError).toBe(true);
    expect(isolatedRefErr.text).toContain("MAIN world");

    // find -i --role link --limit 1
    const foundLink = await h.run(s, 'find "Docs" -i --role link --limit 1');
    expect(foundLink).toContain('link "Docs"');

    // console --filter & --format json & empty export sanitization
    await h.run(
      s,
      'eval "() => { console.warn(\\"needle-warn\\"); console.log(\\"other-log\\"); }"',
    );
    const filteredConsole = await h.run(
      s,
      'console --level warn --filter "needle" --format json',
    );
    expect(filteredConsole).toContain("needle-warn");
    expect(filteredConsole).not.toContain("other-log");

    await h.run(
      s,
      'console --filter "no-such-xyz" --path empty-console.json --format json',
    );
    expect(readFileSync(path.join(h.root, "empty-console.json"), "utf8")).toBe(
      "[]",
    );

    await h.run(s, 'console --filter "no-such-xyz" --path empty-console.txt');
    expect(readFileSync(path.join(h.root, "empty-console.txt"), "utf8")).toBe(
      "",
    );

    // requests --method --status --format json
    const reqJson = await h.run(
      s,
      "requests --method GET --status 2xx --format json",
    );
    expect(reqJson).toContain('"method":"GET"');

    // request --body-only --path
    const reqList = await h.run(s, 'requests --filter "api/data"');
    const apiId = /#(\d+)/.exec(reqList)?.[1];
    expect(apiId).toBeTruthy();
    await h.run(s, `request ${apiId} --body-only --path api-body.json`);
    const bodyRaw = readFileSync(path.join(h.root, "api-body.json"), "utf8");
    expect(bodyRaw).not.toContain("Request headers:");
    expect(() => JSON.parse(bodyRaw)).not.toThrow();

    // storage keys
    await h.run(s, 'storage local set k1 "hello"');
    const keysOut = await h.run(s, "storage local keys");
    expect(keysOut).toContain('"key":"k1"');
    expect(keysOut).toContain('"bytes":5');

    // cdp events --peek keeps buffer intact
    await h.run(s, "cdp Network.enable\ncdp on Network.requestWillBeSent");
    await h.run(s, `goto ${u("/misc")}`);
    const peek1 = await h.run(s, "cdp events Network.requestWillBeSent --peek");
    const peek2 = await h.run(s, "cdp events Network.requestWillBeSent --peek");
    expect(peek1).toContain("Network.requestWillBeSent");
    expect(peek2).toContain("Network.requestWillBeSent");
    // extra unquoted args on cdp raw call fail explicitly instead of silently dropping
    const cdpExtra = await h.call(s, "cdp Runtime.evaluate foo bar");
    expect(cdpExtra.isError).toBe(true);
    expect(cdpExtra.text).toContain("at most 1 extra argument");

    // cdp on --save and storage set --save fail explicitly instead of creating 0-byte files
    const cdpOnSave = await h.call(s, "cdp on Network.loadingFinished --save");
    expect(cdpOnSave.isError).toBe(true);
    expect(cdpOnSave.text).toContain("doesn't produce output");
    const storageSetSave = await h.call(
      s,
      "storage local set tmp_k tmp_v --save",
    );
    expect(storageSetSave.isError).toBe(true);
    expect(storageSetSave.text).toContain("storage keys");

    // cdp events --path write failure must NOT drop buffered events
    h.engine.openSession({
      id: "task-fail-write",
      group: { id: "task-fail-write", name: "task-fail-write" },
      kind: "cli",
      mode: "debugger",
      persistent: false,
      capabilities: ["cdp"],
      io: {
        readFile: async () => {
          throw new Error("no read");
        },
        writeFile: async () => {
          throw new Error("disk full");
        },
      },
    });
    await h.engine.runCommands("task-fail-write", {
      kind: "lines",
      input: `goto ${u("/misc")}\ncdp Network.enable\ncdp on Network.requestWillBeSent\nreload`,
    });
    const failedExport = await h.engine.runCommands("task-fail-write", {
      kind: "lines",
      input: "cdp events Network.requestWillBeSent --path /cannot/write.txt",
    });
    expect(failedExport.ok).toBe(false);
    expect(failedExport.error).toContain("disk full");
    const stillBuffered = await h.engine.runCommands("task-fail-write", {
      kind: "lines",
      input: "cdp events Network.requestWillBeSent --peek",
    });
    expect(stillBuffered.ok).toBe(true);
    expect(stillBuffered.steps[0]?.output).toContain(
      "Network.requestWillBeSent",
    );
    await h.engine.closeSession("task-fail-write");

    // requests --status validates even when buffer is empty
    await h.run(s, "requests --clear");
    const badStatus = await h.call(s, "requests --status bogus");
    expect(badStatus.isError).toBe(true);
    expect(badStatus.text).toContain("Invalid --status filter");
  });

  it("prints one line per action, read output inline and a trailer", async () => {
    const s = session();
    const text = await h.run(
      s,
      `goto ${u("/form")}
fill getByLabel('Customer name') "Secret Name"
check getByLabel('Medium')
click getByRole('button', { name: 'Submit order' })
get text h1
goto ${u("/dialogs")}`,
    );
    expect(text).toBe(`[instance: instance-testb1 "Chrome" (default)]
✓ goto ${u("/form")}
✓ fill getByLabel('Customer name')
✓ check getByLabel('Medium')
✓ click getByRole('button', { name: 'Submit order' }) — → /post
✓ get text h1
Thanks, order received
✓ goto ${u("/dialogs")}
Page: ${u("/dialogs")} — "Dialogs"`);
    expect(text).not.toContain("Secret Name");
  });

  it("stops at the first error and says which steps didn't run", async () => {
    const s = session();
    const { text, isError } = await h.call(
      s,
      `goto ${u("/misc")}\nclick getByRole('button', { name: 'Nope' })\nclick e1\nget title`,
    );
    expect(isError).toBe(true);
    expect(text).toContain(
      "✗ step 2: click getByRole('button', { name: 'Nope' }) — Nothing matches getByRole('button', { name: 'Nope' })",
    );
    expect(text).toContain("Steps 3–4 not run");
    expect(text).toContain(`Page: ${u("/misc")} — "Misc"`);
  });

  it("reports unknown commands and flags", async () => {
    const s = session();
    expect(await h.run(s, "frobnicate")).toMatch(
      /^✗ step 1: frobnicate — Unknown command frobnicate\. Commands: goto,/,
    );
    expect(await h.run(s, "help click\nsnapshot --bogus")).toContain(
      "✗ step 2: snapshot --bogus — snapshot has no --bogus flag. Run `help snapshot`",
    );
  });

  it("runs none of a call's steps when any line is invalid, listing every bad line", async () => {
    const s = session();
    await h.run(s, `goto ${u("/form")}`);
    const { text, isError } = await h.call(
      s,
      `fill getByLabel('Customer name') "Jane"\nclik e1\nget value getByLabel('Customer name')\nsnapshot --bogus`,
    );
    expect(isError).toBe(true);
    expect(text).toMatch(/^✗ step 2: clik — Unknown command clik\./);
    expect(text).toContain(
      "✗ step 4: snapshot --bogus — snapshot has no --bogus flag. Run `help snapshot`",
    );
    expect(text).toContain(
      "Nothing ran: fix these lines and send the call again",
    );
    expect(text).not.toContain("✓");
    expect(await h.run(s, "get value getByLabel('Customer name')")).toBe(
      "✓ get value getByLabel('Customer name')\n",
    );
  });

  it("says how to start when there's no tab", async () => {
    const s = session();
    expect(await h.run(s, "snapshot -i")).toBe(
      "✗ step 1: snapshot -i — There's no tab yet: use `goto <url>`, or `tab list` and `tab select <id>` to use one of the user's tabs",
    );
  });

  it("caps reads and says how to read all of it or narrow them", async () => {
    const s = session();
    const text = await h.run(s, `goto ${u("/big")}\nsnapshot`);
    expect(text.length).toBeLessThan(10_400);
    expect(text).toMatch(
      /… cut at \d+ of \d+ characters: --max all reads the first 75000, or narrow with a target or --depth, or use --path <file> \/ --save to export completely/,
    );
    const more = await h.run(s, "snapshot --max 30000");
    expect(more.length).toBeGreaterThan(20_000);
    const all = await h.run(s, "snapshot --max all");
    expect(all.length).toBeGreaterThan(70_000);
    expect(all).toMatch(
      /… cut at \d+ of \d+ characters: narrow with a target or --depth, or use --path <file> \/ --save to export completely/,
    );
    const small = await h.run(s, "get text --max 200");
    expect(small.length).toBeLessThan(500);
  });

  it("notes new console errors once", async () => {
    const s = session();
    await h.run(s, `goto ${u("/errors")}`);
    const text = await h.run(
      s,
      "click getByRole('button', { name: 'Break' })\nclick getByRole('button', { name: 'Log' })",
    );
    expect(text).toMatch(
      /✓ click getByRole\('button', \{ name: 'Break' \}\) — 1 new console error: TypeError: Cannot read properties of null/,
    );
    expect(text).toMatch(
      /✓ click getByRole\('button', \{ name: 'Log' \}\) — 1 new console error: logged error/,
    );
    const errors = await h.run(s, "console --errors");
    expect(errors).toMatch(
      /\[uncaught\] TypeError: Cannot read properties of null[^\n]*\n\s+at /,
    );
    expect(errors).toContain("[error] logged error");
  });

  it("keeps uncaught errors when a page logs a lot after them", async () => {
    const s = session();
    await h.run(
      s,
      `goto ${u("/errors")}\nclick getByRole('button', { name: 'Break' })\nclick getByRole('button', { name: 'Chatty' })`,
    );
    const text = await h.run(s, "console --errors");
    expect(text).toContain("[uncaught] TypeError");
    expect(text).not.toContain("chatter");
    expect(await h.run(s, "console")).toContain("chatter 599");
  });

  it("help lists every command, and details one", async () => {
    const s = session();
    const all = await h.run(s, "help");
    for (const name of ["goto", "click", "snapshot", "scroll", "help"])
      expect(all).toContain(name);
    expect(all).not.toContain("cdp <");
    expect(await h.run(session(["cdp"]), "help")).toContain("cdp <");
    expect(await h.run(s, "help cdp")).toContain("Needs --caps cdp.");
  });

  it("lists cdp in the tool definition only with --caps cdp", () => {
    const s = session();
    const description = (id: string) => h.engine.tools(id)[0].description;
    expect(description(s)).not.toMatch(/\bcdp\b/);
    expect(description(session(["cdp"]))).toMatch(/\bcdp\b/);
  });
});

describe("targets", () => {
  it("acts on refs, every locator form and CSS", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const snapshot = await h.run(s, "snapshot -i");
    const ref = /button "Save" \[ref=(\w+)\]/.exec(snapshot)?.[1];
    expect(ref).toBeTruthy();
    expect(
      await h.run(s, `click ${ref}\nget text getByTestId('save')`),
    ).toContain("Saved");
    expect(
      await h.run(
        s,
        `fill getByPlaceholder('Search here') "kettle"
get value #search
select getByLabel('Color') "Green"
get value getByLabel('Color')
check getByRole('checkbox', { name: 'Agree' })
get count getByRole('button', { name: 'Item' })
get attr title getByText('Go to form')
get text getByRole('button').filter({ hasText: 'Item' }).nth(1)
get text locator('h1')`,
      ),
    ).toBe(`✓ fill getByPlaceholder('Search here')
✓ get value #search
kettle
✓ select getByLabel('Color') "Green"
✓ get value getByLabel('Color')
g
✓ check getByRole('checkbox', { name: 'Agree' })
✓ get count getByRole('button', { name: 'Item' })
3
✓ get attr title getByText('Go to form')
Form link
✓ get text getByRole('button').filter({ hasText: 'Item' }).nth(1)
Item
✓ get text locator('h1')
Misc`);
  });

  it("fails on several matches and stale refs", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    expect(
      await h.run(s, "click getByRole('button', { name: 'Item' })"),
    ).toContain("getByRole('button', { name: 'Item' }) matched 3 elements");
    const snapshot = await h.run(s, "snapshot -i");
    const ref = /button "Save" \[ref=(\w+)\]/.exec(snapshot)?.[1];
    await h.run(
      s,
      "eval \"() => document.querySelector('[data-testid=save]').remove()\"",
    );
    expect(await h.run(s, `click ${ref}`)).toContain(
      `Ref ${ref} isn't on the page anymore. Run \`snapshot -i\` or use a locator`,
    );
    // After navigating, the old page's refs fail too
    const link = /link "Go to form" .*\[ref=(\w+)\]/.exec(snapshot)?.[1];
    await h.run(s, `goto ${u("/misc")}`);
    expect(await h.run(s, `click ${link}`)).toContain(
      `Ref ${link} isn't on the page anymore`,
    );
  });

  it("keeps refs stable for elements that survive", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const first = await h.run(s, "snapshot -i");
    await h.run(
      s,
      `eval "() => document.body.prepend(Object.assign(document.createElement('button'), { textContent: 'New' }))"`,
    );
    const second = await h.run(s, "snapshot -i");
    const ref = (text: string) => /button "Save" \[ref=(\w+)\]/.exec(text)?.[1];
    expect(ref(second)).toBe(ref(first));
  });

  it("waits for a locator to appear", async () => {
    const s = session();
    expect(
      await h.run(s, `goto ${u("/misc")}\nget text getByText('Loaded later')`),
    ).toContain("Loaded later");
  });

  it("reaches into iframes and shadow DOM", async () => {
    const s = session();
    await h.run(s, `goto ${u("/iframe")}`);
    const snapshot = await h.run(s, "snapshot -i");
    const ref = /button "Inner button" \[ref=(f\d+e\d+)\]/.exec(snapshot)?.[1];
    expect(ref).toBeTruthy();
    expect(await h.run(s, `click ${ref}\nget text ${ref}`)).toContain(
      "Inner clicked",
    );
    expect(
      await h.run(
        s,
        `fill frameLocator('iframe').getByLabel('Inner field') "hi"\nget value frameLocator('iframe').getByLabel('Inner field')`,
      ),
    ).toContain("hi");

    await h.run(s, `goto ${u("/shadow")}`);
    expect(
      await h.run(
        s,
        `click getByRole('button', { name: 'Shadow button' })\nfill getByLabel('Shadow field') "x"\nget text #out`,
      ),
    ).toContain("Shadow clicked");
  });
});

describe("snapshots and find", () => {
  it("scopes and limits depth without breaking refs elsewhere", async () => {
    const s = session();
    await h.run(s, `goto ${u("/repo")}`);
    const scoped = await h.run(
      s,
      "snapshot getByRole('navigation', { name: 'Repository' })",
    );
    expect(scoped).toContain('- navigation "Repository"');
    expect(scoped).not.toContain("Star");
    // A ref from outside the scope still works
    const star = /button "Star this repository" \[ref=(\w+)\]/.exec(
      await h.run(s, 'find "Star"'),
    )?.[1];
    await h.run(s, "snapshot getByRole('navigation', { name: 'Global' })");
    expect(await h.run(s, `get text ${star}`)).toContain("Star 1.2k");
    const shallow = await h.run(s, "snapshot --depth 2");
    expect(shallow).toContain("…");
    expect(
      shallow.split("\n").every((line) => !line.startsWith("      ")),
    ).toBe(true);
  });

  it("find prints matches with ancestors", async () => {
    const s = session();
    await h.run(s, `goto ${u("/list")}`);
    const text = await h.run(s, 'find "homelab"');
    expect(text).toBe('✓ find "homelab"\nNo matches for "homelab"');
    const news = await h.run(s, 'find "past"');
    expect(news).toMatch(/link "past" \[url=\/past\] \[ref=\w+\]/);
  });
});

describe("actions", () => {
  it("names what covers an element", async () => {
    const s = session();
    await h.run(s, `goto ${u("/covered")}`);
    expect(await h.run(s, "click #target")).toContain(
      "#target is covered by `<div#overlay>`. Close or dismiss it first",
    );
  });

  it("clicks through the modal flow once it's closed", async () => {
    const s = session();
    const text = await h.run(
      s,
      `goto ${u("/modal")}
click getByRole('button', { name: 'Close' })
click getByRole('button', { name: 'Read article' })
get text #out`,
    );
    expect(text).toContain("Article opened");
  });

  it("refuses input and screenshots in a tab Chrome doesn't render, rather than queueing them", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    hiddenTabs.forceHidden = true;
    for (const step of [
      "click #far",
      "hover #hoverme",
      "press Enter",
      "scroll down",
      "screenshot",
    ]) {
      expect(await h.run(s, step)).toContain(HIDDEN_TAB_MESSAGE);
    }
    // Reading still works
    expect(await h.run(s, "get text #far")).not.toContain("✗");
    hiddenTabs.forceHidden = false;
    expect(await h.run(s, "click #far\nget text #far")).toContain(
      "far clicked",
    );
  });

  it("scrolls the page, a scroll area or to a target, noting where it ended", async () => {
    const s = session();
    const text = await h.run(
      s,
      `goto ${u("/scroll")}
scroll down 500
scroll bottom
scroll up
scroll top
scroll bottom --in #deep
scroll #end
eval "() => [scrollY > 2000, pane.scrollTop > 0]"`,
    );
    expect(text).toMatch(/✓ scroll down 500 — at 500 of \d+ px/);
    expect(text).toMatch(/✓ scroll bottom — at the bottom of the page, \d+ px/);
    expect(text).toMatch(/✓ scroll up — at \d+ of \d+ px/);
    expect(text).toContain("✓ scroll top — at the top of the page");
    expect(text).toMatch(
      /✓ scroll bottom --in #deep — at the bottom of the scroll area, \d+ px/,
    );
    expect(text).toContain("[true,true]");
    expect(await h.run(s, "scroll top 100")).toContain(
      "scroll top takes no <px>",
    );
    expect(await h.run(s, "scroll #end --in #pane")).toContain(
      "scroll <target> takes no <px> or --in",
    );
  });

  it("scrolls an app's main pane when the page itself doesn't scroll", async () => {
    const s = session();
    const text = await h.run(
      s,
      `goto ${u("/app-shell")}
scroll Bottom
scroll down 10.5
eval "() => [document.querySelector('main').scrollTop > 3000, document.querySelector('nav').scrollTop]"`,
    );
    expect(text).toMatch(
      /✓ scroll Bottom — at the bottom of the scroll area, \d+ px/,
    );
    expect(text).toContain("[true,0]");
  });

  it("loads more of a feed by scrolling to the bottom", async () => {
    const s = session();
    const text = await h.run(
      s,
      `goto ${u("/feed")}
${Array.from({ length: 4 }, () => "scroll bottom\nwait 500").join("\n")}
find "lighthouse"
get text #sentinel`,
    );
    expect(text).toContain("Post 37: a lighthouse keeper's notes");
    expect(text).toContain("You're all caught up");
  });

  it("keeps a background tab rendering with focus emulation", async () => {
    const s = session();
    expect(
      await h.run(
        s,
        `goto ${u("/misc")}\neval "() => document.visibilityState"`,
      ),
    ).toContain('"visible"');
  });

  it("clicks with modifiers, right button and double click", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    await h.run(
      s,
      `eval "() => { const b = document.querySelector('#far'); for (const t of ['click','dblclick','contextmenu']) b.addEventListener(t, e => b.dataset[t] = e.shiftKey + ':' + e.button) }"`,
    );
    await h.run(
      s,
      "click #far --modifiers Shift\nclick #far --double\nclick #far --button right",
    );
    expect(await h.run(s, `eval "el => ({ ...el.dataset })" #far`)).toContain(
      '{"click":"false:0","dblclick":"false:0","contextmenu":"false:2"}',
    );
    expect(await h.run(s, "click #far --modifiers Hyper")).toContain(
      "--modifiers takes",
    );
  });

  it("types key by key unless --paste or the text is long", async () => {
    const s = session();
    await h.run(
      s,
      `goto ${u("/form")}
eval "() => { const el = document.querySelector('input[type=text], input:not([type])'); window.keys = 0; el.addEventListener('keyup', () => window.keys++); el.id = 'typed' }"
click #typed`,
    );
    const typed = async (line: string) => {
      await h.run(
        s,
        `eval "() => { window.keys = 0; document.querySelector('#typed').value = '' }"\n${line}`,
      );
      return h.run(
        s,
        `eval "() => [window.keys, document.querySelector('#typed').value.length]"`,
      );
    };
    expect(await typed(`type "Toro"`)).toContain("[4,4]");
    expect(await typed(`type "Toro" --paste`)).toContain("[0,4]");
    expect(await typed(`type "${"a".repeat(201)}"`)).toContain("[0,201]");
    expect(await h.run(s, `type "x" --slowly --paste`)).toContain(
      "--slowly or --paste, not both",
    );
  });

  it("types into the focused element, presses keys and waits", async () => {
    const s = session();
    const text = await h.run(
      s,
      `goto ${u("/search")}
click getByLabel('Search products')
type "lamp"
press Enter
wait --url **/search?q=lamp*
wait --text "5 results"
wait 50
get text getByRole('listitem').first()`,
    );
    expect(text).toContain("✓ type\n");
    // The trailer has the URL, so the last step's own note is dropped
    expect(text).toContain("✓ press Enter\n");
    expect(text).toContain(`Page: ${u("/search?q=lamp")} — "Search: lamp"`);
    expect(text).toContain("Red lamp 6");
    expect(await h.run(s, `wait --text "Nope" --timeout 300`)).toContain(
      "Timed out after 300 ms",
    );
    expect(
      await h.run(
        s,
        "click getByRole('link', { name: 'Next' })\nwait --gone \"Red lamp 6\"",
      ),
    ).not.toContain("✗");
  });

  it("goes back, forward and reloads", async () => {
    const s = session();
    await h.run(
      s,
      `goto ${u("/list")}\nclick getByRole('link', { name: 'new', exact: true })`,
    );
    expect(await h.run(s, "back\nforward")).toBe(
      "✓ back — → /list\n✓ forward — → /newest",
    );
    expect(await h.run(s, "reload\nget title")).toContain(
      "New Links | Hacker Newz",
    );
  });

  it("uploads files read through the session", async () => {
    const s = session();
    writeFileSync(path.join(h.root, "a.txt"), "hello");
    writeFileSync(path.join(h.root, "b.txt"), "hi");
    await h.run(s, `goto ${u("/upload")}`);
    expect(await h.run(s, "upload #file a.txt b.txt\nget text #out")).toContain(
      "a.txt:5,b.txt:2",
    );
    expect(
      await h.run(
        s,
        "upload getByRole('button', { name: 'Choose' }) b.txt\nget text #out",
      ),
    ).toContain("b.txt:2");
    expect(await h.run(s, "upload #file ../missing.txt")).toContain("ENOENT");
  });

  it("evaluates functions and expressions in the page", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    expect(await h.run(s, `eval "() => document.title"`)).toContain('"Misc"');
    expect(await h.run(s, `eval "1 + 1"`)).toContain("\n2");
    expect(await h.run(s, `eval "async el => el.textContent" h1`)).toContain(
      '"Misc"',
    );
    expect(
      await h.run(s, `eval "() => { throw new Error('nope') }"`),
    ).toContain("nope");
  });

  it("runs eval's code with its own escapes", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    expect(await h.run(s, `eval "() => ['a', 'b'].join('\\n')"`)).toContain(
      '"a\\nb"',
    );
    expect(await h.run(s, `eval "() => /\\d+/.exec('x42')[0]"`)).toContain(
      '"42"',
    );
  });

  it("lists console messages and requests", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}\nwait 200`);
    expect(await h.run(s, "console")).toContain("[log] hello from misc");
    const requests = await h.run(s, "requests");
    expect(requests).toMatch(/#\d+ GET 200 .*\/misc/);
    expect(requests).toMatch(/#(\d+) GET 200 .*\/api\/data/);
    const id = /#(\d+) GET 200 .*\/api\/data/.exec(requests)?.[1];
    const detail = await h.run(s, `request ${id} --body`);
    expect(detail).toContain("content-type: application/json");
    expect(detail).toContain('{"ok":true');
    expect(await h.run(s, 'requests --filter "api"')).not.toContain("/misc");
  });

  it("takes full-resolution stitched PNG screenshots on ultra-tall pages and bounded JPEGs with --max-side", async () => {
    const s = session();
    await h.run(s, `goto ${u("/scroll")}`);
    const bounded = await h.call(
      s,
      "screenshot --full --max-side 1568 --path shot.jpg",
    );
    const boundedImg = bounded.result.content.find(
      (item) => item.type === "image",
    ) as { data: string; mimeType: string };
    expect(boundedImg.mimeType).toBe("image/jpeg");
    const [, bw, bh] = /(\d+)×(\d+) JPEG/.exec(bounded.text) ?? [];
    expect(Math.max(Number(bw), Number(bh))).toBeLessThanOrEqual(1568);
    expect(bounded.text).toContain(`saved to ${path.join(h.root, "shot.jpg")}`);

    // Ultra-tall page (>16,384px): --path preserves full native resolution via lossless tiled PNG
    await h.run(s, `goto ${u("/big")}`);
    const beforeScroll = await h.run(s, 'eval "() => [scrollX, scrollY]"');
    const tall = await h.call(s, "screenshot --full --path full-big.png");
    const tallImg = tall.result.content.find(
      (item) => item.type === "image",
    ) as { data: string; mimeType: string };
    expect(tallImg.mimeType).toBe("image/png");
    const [, tw, th] = /(\d+)×(\d+) PNG/.exec(tall.text) ?? [];
    expect(Number(tw)).toBeGreaterThanOrEqual(800);
    expect(Number(th)).toBeGreaterThan(16_384);
    expect(tall.text).toMatch(/\d+ tiles/);
    expect(tall.text).toContain(
      `saved to ${path.join(h.root, "full-big.png")}`,
    );
    const savedBytes = readFileSync(path.join(h.root, "full-big.png"));
    expect(savedBytes.subarray(1, 4).toString()).toBe("PNG");
    expect(savedBytes.readUInt32BE(16)).toBe(Number(tw));
    expect(savedBytes.readUInt32BE(20)).toBe(Number(th));
    // Scroll position and DOM styles restored after tiled capture
    expect(await h.run(s, 'eval "() => [scrollX, scrollY]"')).toBe(
      beforeScroll,
    );
  });

  it("leaves zero cursor DOM or window.__browsermcp_* globals on click and target eval", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    await h.run(s, 'click #far\neval "el => el.textContent" h1');
    const leaks = await h.run(
      s,
      `eval "() => ({ cursor: !!document.getElementById('__browsermcp_cursor'), globals: Object.keys(window).filter(k => k.includes('browsermcp')) })"`,
    );
    expect(leaks).toContain('{"cursor":false,"globals":[]}');
  });

  it("supports eval --world isolated and wait --quiet", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    await h.run(s, `eval "() => { window.__mainOnly = 'secret'; }"`);
    const isolated = await h.run(
      s,
      `eval --world isolated "() => ({ title: document.title, seen: typeof window.__mainOnly })"`,
    );
    expect(isolated).toContain('"title":"Misc"');
    expect(isolated).toContain('"seen":"undefined"');
    expect(await h.run(s, "wait --quiet 100 --timeout 2000")).not.toContain(
      "✗",
    );
  });

  it("saves the page as a PDF, without overwriting a file it named itself", async () => {
    const s = session();
    await h.run(s, `goto ${u("/scroll")}`);
    const first = await h.run(s, "pdf");
    expect(first).toMatch(
      new RegExp(
        `✓ pdf — \\d+ pages, \\d+ KB, saved to ${escapeRegExp(path.join(h.root, "Scroll.pdf"))}`,
      ),
    );
    expect(
      readFileSync(path.join(h.root, "Scroll.pdf")).subarray(0, 5).toString(),
    ).toBe("%PDF-");
    expect(await h.run(s, "pdf")).toContain(
      path.join(h.root, "Scroll (1).pdf"),
    );
    expect(await h.run(s, "pdf wide.pdf --landscape\npdf wide.pdf")).toContain(
      `saved to ${path.join(h.root, "wide.pdf")}\n✓ pdf wide.pdf —`,
    );
  });

  it("downloads files as the page would fetch them, naming them as a browser would", async () => {
    const s = session();
    await h.run(s, `goto ${u("/files")}`);
    const saved = (name: string) =>
      readFileSync(path.join(h.root, name), "utf8");
    // The server's name (filename* first), the link's download name, the URL's last segment
    expect(
      await h.run(
        s,
        "download getByRole('link', { name: 'Report' })\ndownload getByRole('link', { name: 'Data' })\ndownload getByRole('img', { name: 'Pixel' })",
      ),
    )
      .toBe(`✓ download getByRole('link', { name: 'Report' }) — 20 B text/csv, saved to ${path.join(h.root, "Q3 report – final.csv")}
✓ download getByRole('link', { name: 'Data' }) — 11 B application/json, saved to ${path.join(h.root, "named.json")}
✓ download getByRole('img', { name: 'Pixel' }) — 68 B image/png, saved to ${path.join(h.root, "pixel.png")}`);
    expect(saved("Q3 report – final.csv")).toBe("month,total\nJuly,10\n");
    expect(
      readFileSync(path.join(h.root, "pixel.png")).subarray(1, 4).toString(),
    ).toBe("PNG");
    // A relative URL, again (so a new name), and to --path (overwriting)
    expect(await h.run(s, "download /files/data")).toContain(
      path.join(h.root, "data.json"),
    );
    expect(await h.run(s, "download ./files/data")).toContain(
      path.join(h.root, "data (1).json"),
    );
    writeFileSync(path.join(h.root, "mine.json"), "old");
    await h.run(s, "download /files/data --path mine.json");
    expect(saved("mine.json")).toBe('{"ok":true}');
    // A file the page made
    expect(
      await h.run(s, "download getByRole('link', { name: 'Notes' })"),
    ).toContain(`text/plain, saved to ${path.join(h.root, "notes.txt")}`);
    expect(saved("notes.txt")).toBe("made in the page");
    // A CSS selector with a pseudo-class is a target, not a URL with the scheme a:
    expect(await h.run(s, "download a:nth-of-type(2)")).toContain(
      path.join(h.root, "named (1).json"),
    );
  });

  it("downloads a link in another origin's iframe as that frame would", async () => {
    const s = session();
    await h.run(s, `goto ${u("/files-frame")}\nwait 500`);
    const ref = /\[ref=(f\d+e\d+)\]/.exec(await h.run(s, 'find "Data"'))?.[1];
    expect(ref).toBeDefined();
    expect(await h.run(s, `download ${ref} --path framed.json`)).toContain(
      `11 B application/json, saved to ${path.join(h.root, "framed.json")}`,
    );
  });

  it("says why a download failed", async () => {
    const s = session();
    await h.run(s, `goto ${u("/files")}`);
    expect(
      await h.run(s, "download getByRole('link', { name: 'Missing' })"),
    ).toContain(`— ${u("/files/missing.pdf")} answered 404 Not Found`);
    expect(await h.run(s, "download /files/big.bin")).toContain(
      "is over 25 MB (26 MB), the most download fetches",
    );
    expect(
      await h.run(s, "download getByRole('link', { name: 'Other origin' })"),
    ).toContain("for another site's file, CORS apply");
    expect(
      await h.run(s, "download getByRole('button', { name: 'Not a link' })"),
    ).toContain("isn't a link and has no src");
  });
});

describe("dialogs", () => {
  it("ends the batch on a dialog and answers it", async () => {
    const s = session();
    await h.run(s, `goto ${u("/dialogs")}`);
    const text = await h.run(
      s,
      "click getByRole('button', { name: 'Confirm' })\nget text #out",
    );
    expect(text).toContain(
      "✓ click getByRole('button', { name: 'Confirm' }) — confirm dialog \"Sure?\" opened. Answer it with `dialog accept` or `dialog dismiss`",
    );
    expect(text).toContain("Step 2 not run (a dialog is open)");
    expect(await h.run(s, "get title")).toContain("is open. Answer it with");
    expect(await h.run(s, "dialog accept\nget text #out")).toContain(
      "✓ dialog accept\n✓ get text #out\nyes",
    );
    await h.run(s, "click getByRole('button', { name: 'Prompt' })");
    const prompt = await h.run(s, 'dialog accept "Ada"\nget text #out');
    expect(prompt).toContain("Ada");
    expect(prompt).not.toContain('"Ada"');
    expect(await h.run(s, "dialog dismiss")).toContain("No dialog is open");
  });
});

describe("tabs", () => {
  it("opens its own tab in the app's group, lists and closes tabs", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const userTab = await h.backend.openUserTab(u("/repo"));
    const list = await h.run(s, "tab list");
    expect(list).toMatch(
      new RegExp(`\\* (\\d+) "Misc" — ${u("/misc")} \\(yours\\)`),
    );
    expect(list).toContain(`${userTab} "acme/widget: Widgets for everyone"`);
    const own = Number(/\* (\d+)/.exec(list)?.[1]);
    expect(h.backend.sessionOf(own)).toBe(s);
    expect(h.backend.originOf(own)).toBe("ai");
    expect(await h.run(s, `tab close ${userTab}`)).toContain(
      `Tab ${userTab} isn't one you opened`,
    );
    expect(await h.run(s, `tab select ${userTab}\nget title`)).toContain(
      "acme/widget",
    );
    expect(h.backend.sessionOf(userTab)).toBe(s);
    expect(h.backend.originOf(userTab)).toBe("user");
    expect(await h.run(s, `tab close ${own}`)).toContain(`✓ tab close ${own}`);
    expect(h.backend.tabs().some((tab) => tab.tabId === own)).toBe(false);
    expect(await h.run(s, "tab new\ntab list")).toMatch(
      /\* \d+ "" — about:blank \(yours\)/,
    );
  });

  it("notes tabs that pages open and lets the agent switch to them", async () => {
    const s = session();
    await h.run(s, `goto ${u("/popup")}`);
    const text = await h.run(
      s,
      "click getByRole('link', { name: 'Open form' })",
    );
    expect(text).toMatch(/opened tab \d+ "Pizza order"/);
    const tabId = /opened tab (\d+)/.exec(text)?.[1];
    expect(tabId).toBeTruthy();
    expect(h.backend.sessionOf(Number(tabId))).toBe(s);
    expect(h.backend.originOf(Number(tabId))).toBe("ai");
    expect(await h.run(s, `tab select ${tabId}\nget title`)).toContain(
      "Pizza order",
    );
    expect(await h.run(s, `tab close ${tabId}`)).not.toContain("✗");
  });

  it("notes a tab the page opened when the extension reports it late", async () => {
    const s = session();
    await h.run(s, `goto ${u("/popup")}`);
    const opener = await currentTabId(s);
    // Later than a click waits for a navigation to start
    h.backend.tabOpenedDelayMs = 1500;
    const link = await h.run(
      s,
      "click getByRole('link', { name: 'Open form' })",
    );
    expect(link).toMatch(/✓ click .* — opened tab \d+/);
    const popup = await h.run(
      s,
      "click getByRole('button', { name: 'Open list' })\nget title",
    );
    // On the click's line, not the next step's
    expect(popup).toMatch(/✓ click .* — opened tab \d+.*\n/);
    expect(popup).not.toMatch(/✓ get title — opened/);
    for (const text of [link, popup]) {
      const tabId = /opened tab (\d+)/.exec(text)?.[1];
      expect(await h.run(s, `tab close ${tabId}`)).not.toContain("✗");
    }
    // A window whose report is still to come when its step gives up waiting
    openedTabWait.ms = 200;
    h.backend.tabOpenedDelayMs = 20_000;
    await h.run(s, "click getByRole('link', { name: 'Open form' })");
    // Only windows a step opens count: later steps, on the opener or after coming back to it, wait for none (each would wait a minute)
    openedTabWait.ms = 60_000;
    const started = Date.now();
    expect(
      await h.run(s, `get title\ntab new\ntab select ${opener}\nget title`),
    ).not.toContain("✗");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("uses a tab dragged into the session's group", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const dragged = await h.backend.openUserTab(u("/repo"));
    h.backend.assign(dragged, s);
    expect(await h.run(s, "get title")).toContain("acme/widget");
    h.backend.assign(dragged, null);
    // Releasing the tab takes a few CDP round trips, which a loaded machine slows
    await vi.waitFor(() => expect(h.backend.isClaimed(dragged)).toBe(false), {
      timeout: 10_000,
    });
    expect(await h.run(s, "get title")).toContain("There's no tab yet");
  });

  it("serializes calls on the same tab", async () => {
    const s1 = session();
    await h.run(s1, `goto ${u("/misc")}`);
    const tabId = Number(/\* (\d+)/.exec(await h.run(s1, "tab list"))?.[1]);
    const s2 = session();
    await h.run(s2, `tab select ${tabId}`);
    const order: string[] = [];
    await Promise.all([
      h.run(s1, 'wait 300\neval "() => 1"').then(() => order.push("s1")),
      new Promise((r) => setTimeout(r, 50))
        .then(() => h.run(s2, "get title"))
        .then(() => order.push("s2")),
    ]);
    expect(order).toEqual(["s1", "s2"]);
  });

  it("cleans up AI tabs on session close while keeping user tabs open", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const aiTab = Number(/\* (\d+)/.exec(await h.run(s, "tab list"))?.[1]);
    const userTab = await h.backend.openUserTab(u("/repo"));
    h.backend.assign(userTab, s);
    await h.run(s, "get title");
    expect(h.backend.isClaimed(aiTab)).toBe(true);
    expect(h.backend.isClaimed(userTab)).toBe(true);

    // Default close-ai-tabs closes AI tab and ungroups user tab without closing it
    const res = await h.engine.closeSession(s);
    expect(h.backend.isClaimed(aiTab)).toBe(false);
    expect(h.backend.isClaimed(userTab)).toBe(false);
    expect(res.closedTabIds).toEqual([aiTab]);
    expect(res.ungroupedTabIds).toEqual([userTab]);
    expect(h.backend.tabs().some((tab) => tab.tabId === aiTab)).toBe(false);
    expect(h.backend.tabs().some((tab) => tab.tabId === userTab)).toBe(true);
    expect(h.backend.sessionOf(userTab)).toBeUndefined();

    // ungroup-only keeps AI tabs open and ungrouped
    const s2 = session();
    await h.run(s2, `goto ${u("/misc")}`);
    const aiTab2 = Number(/\* (\d+)/.exec(await h.run(s2, "tab list"))?.[1]);
    const res2 = await h.engine.closeSession(s2, { action: "ungroup-only" });
    expect(res2.closedTabIds).toEqual([]);
    expect(res2.ungroupedTabIds).toEqual([aiTab2]);
    expect(h.backend.tabs().some((tab) => tab.tabId === aiTab2)).toBe(true);
  });

  it("passes on the backend's pause and unavailable messages", async () => {
    const s = session();
    h.backend.unavailable =
      "Click Allow in the Browser MCP extension's popup. The code is 482 913";
    expect(await h.run(s, `goto ${u("/misc")}`)).toBe(
      "Click Allow in the Browser MCP extension's popup. The code is 482 913",
    );
    h.backend.unavailable = null;
    h.backend.setPaused(true);
    expect(await h.run(s, "tab list")).toBe(
      "The user paused Browser MCP. Ask them to click Resume in its popup",
    );
    expect(await h.run(s, "help goto")).toContain("goto <url>");
    h.backend.setPaused(false);
  });
});

describe("cdp", () => {
  it("answers with the flag that turns it on", async () => {
    const s = session();
    expect(await h.run(s, "cdp Runtime.evaluate {}")).toContain(
      "`cdp` is off. Start @browsermcp/mcp with `--caps cdp` to turn it on",
    );
  });

  it("sends commands, buffers events and cleans up on release", async () => {
    const s = session(["cdp"]);
    await h.run(s, `goto ${u("/misc")}`);
    const tabId = Number(/\* (\d+)/.exec(await h.run(s, "tab list"))?.[1]);
    expect(
      await h.run(
        s,
        `cdp Runtime.evaluate {"expression":"1+2","returnByValue":true}`,
      ),
    ).toContain('{"result":{"type":"number","value":3,"description":"3"}}');
    const text = await h.run(
      s,
      `cdp Network.enable
cdp on Network.requestWillBeSent
cdp Network.setExtraHTTPHeaders {"headers":{"x-agent":"yes"}}
cdp Emulation.setEmulatedMedia {"media":"print"}
reload
cdp events Network.requestWillBeSent --max 2000`,
    );
    expect(text).toContain("Network.requestWillBeSent {");
    expect(
      await h.run(s, `eval "() => matchMedia('print').matches"`),
    ).toContain("true");
    // The debugger pauses: every result says so until it resumes
    await h.run(s, "cdp Debugger.enable");
    const paused = h.run(
      s,
      `cdp Debugger.pause\ncdp wait Debugger.paused --timeout 3000`,
    );
    setTimeout(
      () =>
        void h.backend
          .pageOf(tabId)
          .evaluate("1")
          .catch(() => {}),
      200,
    );
    expect(await paused).toContain("⏸ The debugger is paused");
    expect(await h.run(s, "cdp Debugger.resume")).not.toContain("⏸");

    await h.engine.closeSession(s, { action: "ungroup-only" });
    const page = h.backend.pageOf(tabId);
    expect(await page.evaluate(() => matchMedia("print").matches)).toBe(false);
    const headers = await Promise.all([
      page.waitForRequest(/misc/),
      page.reload(),
    ]).then(([request]) => request.allHeaders());
    expect(headers["x-agent"]).toBeUndefined();
  });
});

/** The current tab's ID, from `tab list` */
const currentTabId = async (s: string) =>
  Number(/\* (\d+)/.exec(await h.run(s, "tab list"))?.[1]);

describe("steps that hang", () => {
  it("abandons a step that never finishes and frees its tab", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const tabId = await currentTabId(s);
    const defaults = { ...stepLimits };
    stepLimits.defaultMs = 1000;
    try {
      const { text, isError } = await h.call(
        s,
        `eval "() => new Promise(() => {})"\nget title`,
      );
      expect(isError).toBe(true);
      expect(text).toContain(
        '✗ step 1: eval "() => new Promise(() => {})" — Timed out after 1 s',
      );
      expect(text).toContain("Step 2 not run");
    } finally {
      Object.assign(stepLimits, defaults);
    }
    // The tab is free for this session and others
    expect(await h.run(s, "get title")).toContain("Misc");
    const other = session();
    expect(await h.run(other, `tab select ${tabId}\nget title`)).toContain(
      "Misc",
    );
  });

  it("refuses wait and goto while a dialog is open, and answers it after", async () => {
    const s = session();
    await h.run(s, `goto ${u("/dialogs")}`);
    expect(
      await h.run(s, "click getByRole('button', { name: 'Alert' })"),
    ).toContain("alert dialog");
    const started = Date.now();
    expect(await h.run(s, 'wait --text "x" --timeout 1000')).toContain(
      'alert dialog "Hello there" is open',
    );
    expect(await h.run(s, `goto ${u("/misc")}`)).toContain("is open");
    expect(Date.now() - started).toBeLessThan(5000);
    // wait <ms> and tab commands still run
    expect(await h.run(s, "wait 10\ntab list")).not.toContain("✗");
    expect(await h.run(s, "dialog accept\nget title")).toContain("Dialogs");
  });

  it("clears a dialog the user answered in Chrome", async () => {
    const s = session();
    await h.run(s, `goto ${u("/dialogs")}`);
    const tabId = await currentTabId(s);
    // Stands in for the user's Chrome (attaching hangs while a dialog is open)
    const cdp = await h.backend.cdpSession(tabId);
    await cdp.send("Page.enable");
    await h.run(s, "click getByRole('button', { name: 'Confirm' })");
    expect(await h.run(s, "get text #out")).toContain("is open");
    await cdp.send("Page.handleJavaScriptDialog", { accept: true });
    await cdp.detach();
    await new Promise((r) => setTimeout(r, 100));
    expect(await h.run(s, "get text #out")).toBe("✓ get text #out\nyes");
  });
});

describe("typed text", () => {
  it("isn't echoed back when a line is invalid", async () => {
    const s = session();
    await h.run(s, `goto ${u("/form")}`);
    const cases: [string, string][] = [
      [
        `fill getByLabel('Telephone') "hunter2" --bogus`,
        "✗ step 1: fill getByLabel('Telephone') — fill has no --bogus flag",
      ],
      [`fill e1 "hunt\\er2"`, "✗ step 1: fill — Bad escaping"],
      [`fill "hunter2"`, "✗ step 1: fill — fill takes a target and the text"],
      [
        `fill getByLabel('Telephone') hunter2 more`,
        "✗ step 1: fill getByLabel('Telephone') — fill takes at most 2 arguments, got 3",
      ],
      [`type "hunter2" --bogus`, "✗ step 1: type — type has no --bogus flag"],
      [
        `dialog accept "hunter2" --bogus`,
        "✗ step 1: dialog accept — dialog has",
      ],
      [`dialog "hunter2"`, "✗ step 1: dialog — "],
      [`fil e1 "hunter2"`, "✗ step 1: fil — Unknown command fil"],
    ];
    for (const [line, expected] of cases) {
      const { text, isError } = await h.call(s, `get title\n${line}`);
      expect(isError, line).toBe(true);
      expect(text, line).toContain(expected.replace("step 1", "step 2"));
      expect(text, line).not.toContain("hunt");
    }
  });

  it("takes single-quoted text and refuses extra arguments", async () => {
    const s = session();
    await h.run(s, `goto ${u("/form")}`);
    expect(
      await h.run(
        s,
        `fill getByLabel('Customer name') 'Jane Doe'\nget value getByLabel('Customer name')`,
      ),
    ).toContain("\nJane Doe");
    expect(await h.run(s, "back now")).toContain(
      "back takes no arguments, got 1",
    );
  });
});

describe("locks", () => {
  it("locks the tab a call moves to", async () => {
    const owner = session();
    await h.run(owner, `goto ${u("/misc")}`);
    const tabId = await currentTabId(owner);
    const mover = session();
    const order: string[] = [];
    await Promise.all([
      h
        .run(mover, `tab select ${tabId}\nwait 300\neval "() => 1"`)
        .then(() => order.push("mover")),
      new Promise((r) => setTimeout(r, 100))
        .then(() => h.run(owner, "get title"))
        .then(() => order.push("owner")),
    ]);
    expect(order).toEqual(["mover", "owner"]);
  });
});

describe("response limits", () => {
  it("keeps status lines and the trailer when output fills the response", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const big = `eval "() => 'x'.repeat(60000)" --max all`;
    const { text } = await h.call(
      s,
      `${big}\n${big}\nclick getByRole('button', { name: 'Nope' })`,
    );
    expect(text.length).toBeLessThanOrEqual(80_000);
    expect(text).toContain("the response is capped at 80000 characters");
    expect(text).toContain("✗ step 3: click");
    expect(text).toContain(`Page: ${u("/misc")} — "Misc"`);
  });

  it("caps images per response", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const { result, text } = await h.call(
      s,
      "screenshot\nscreenshot\nscreenshot\nscreenshot",
    );
    expect(result.content.filter((item) => item.type === "image")).toHaveLength(
      3,
    );
    expect(text).toContain("image left out: at most 3 per response");
  });
});

describe("idle release", () => {
  it("releases tabs idle longer than idleReleaseMs and claims them again on use", async () => {
    const idle = await startHarness({ idleReleaseMs: 300 });
    try {
      const s = idle.openSession();
      await idle.run(s, `goto ${idle.fixtures.url("/misc")}`);
      const tabId = Number(/\* (\d+)/.exec(await idle.run(s, "tab list"))?.[1]);
      expect(idle.backend.isClaimed(tabId)).toBe(true);
      await new Promise((r) => setTimeout(r, 700));
      expect(idle.backend.isClaimed(tabId)).toBe(false);
      expect(await idle.run(s, "get title")).toContain("Misc");
      expect(idle.backend.isClaimed(tabId)).toBe(true);
    } finally {
      await idle.close();
    }
  });
});

describe("zoom", () => {
  it("clicks land at 125% zoom", async () => {
    const zoomed = await startHarness({ zoom: 1.25 });
    try {
      const s = zoomed.openSession();
      await zoomed.run(s, `goto ${zoomed.fixtures.url("/zoom")}`);
      expect(await zoomed.run(s, `eval "() => devicePixelRatio"`)).toContain(
        "1.25",
      );
      for (const i of [0, 7, 11]) {
        expect(
          await zoomed.run(
            s,
            `click getByRole('button', { name: 'B${i}', exact: true })\nget text #out`,
          ),
        ).toContain(`clicked ${i}`);
      }
    } finally {
      await zoomed.close();
    }
  });
});

describe("v2 commands & CLI execution", () => {
  it("supports instance list|use|current, browser alias, tab new --instance, and session info|list", async () => {
    const s1 = session();
    const s2 = session();

    // instance is always visible in help even with 1 browser
    const helpText = await h.run(s1, "help");
    expect(helpText).toContain("instance list | instance use");
    expect(helpText).toContain("cookies");
    expect(helpText).toContain("storage");
    expect(helpText).toContain("session list | session info");

    // help --json and help <cmd> --json return structured metadata
    const helpJsonOut = await h.cli(s1, {
      kind: "argv",
      argv: ["help", "--json"],
    });
    expect(helpJsonOut.ok).toBe(true);
    expect(helpJsonOut.exitCode).toBe(0);
    const catalog = JSON.parse(helpJsonOut.steps[0].output!);
    expect(catalog.concepts.instance).toContain("Chrome profile");
    expect(catalog.concepts.session).toContain("tab group");
    expect(
      catalog.commands.some((c: { name: string }) => c.name === "cookies"),
    ).toBe(true);

    const waitJsonOut = await h.cli(s1, {
      kind: "argv",
      argv: ["help", "wait", "--json"],
    });
    const waitMeta = JSON.parse(waitJsonOut.steps[0].output!);
    expect(waitMeta.name).toBe("wait");
    expect(waitMeta.flags.network).toBe("boolean");
    expect(waitMeta.flags.fn).toBe("string");

    // instance list / use / current and browser alias
    const instList = await h.run(s1, "instance list");
    expect(instList).toContain('* instance-testb1 "Chrome"');
    expect(await h.run(s1, "instance current")).toContain(
      'instance-testb1 "Chrome"',
    );
    expect(await h.run(s1, "instance use Chrome")).toContain(
      'new tabs open in instance-testb1 ("Chrome")',
    );
    expect(await h.run(s1, "browser use instance-testb1")).toContain(
      'new tabs open in instance-testb1 ("Chrome")',
    );
    expect(await h.run(s1, "instance use Missing")).toContain(
      'There\'s no browser "Missing"',
    );

    // tab new --instance and --browser
    const tabRes = await h.run(
      s1,
      `tab new --instance instance-testb1 ${u("/misc")}`,
    );
    expect(tabRes).toMatch(/✓ tab new --instance instance-testb1 .* — tab \d+/);
    expect(await h.run(s2, `tab new --browser Chrome ${u("/form")}`)).toMatch(
      /✓ tab new --browser Chrome .* — tab \d+/,
    );

    // session info and session list
    const infoOut = await h.run(s1, "session info");
    expect(infoOut).toContain(`id: ${s1}`);
    expect(infoOut).toContain("instance: instance-testb1");
    const listOut = await h.run(s1, "session list");
    expect(listOut).toContain(`* ${s1}`);
    expect(listOut).toContain(`  ${s2}`);
  });

  it("supports cookies get|set|clear with flags and value masking", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);
    const setOut = await h.run(
      s,
      'cookies set session_tok "secret-val" --httpOnly --sameSite Lax --path /',
    );
    expect(setOut).toContain("✓ cookies set session_tok");
    expect(setOut).not.toContain("secret-val");

    const getOut = await h.run(s, "cookies get --name session_tok");
    expect(getOut).toContain('"name":"session_tok"');
    expect(getOut).toContain('"value":"secret-val"');
    expect(getOut).toContain('"httpOnly":true');
    expect(getOut).toContain('"sameSite":"Lax"');

    const headerOut = await h.run(
      s,
      "cookies get --name session_tok --format header",
    );
    expect(headerOut).toContain("session_tok=secret-val");

    const savedCookies = await h.run(
      s,
      "cookies get --name session_tok --path cookies.json",
    );
    expect(savedCookies).toContain("Saved ");
    expect(
      JSON.parse(readFileSync(path.join(h.root, "cookies.json"), "utf8")),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "session_tok", value: "secret-val" }),
      ]),
    );

    const badSave = await h.call(s, "cookies set bad_k bad_v --save");
    expect(badSave.isError).toBe(true);
    expect(badSave.text).toContain("cookies get");

    // Sessions with supportsWrite: false reject --path/--save upfront
    h.engine.openSession({
      id: "task-ro-io",
      group: { id: "task-ro-io", name: "task-ro-io" },
      kind: "api",
      mode: "debugger",
      persistent: false,
      capabilities: [],
      io: {
        supportsWrite: false,
        readFile: async () => {
          throw new Error("no read");
        },
        writeFile: async () => {
          throw new Error("no write");
        },
      },
    });
    const noWrite = await h.engine.runCommands("task-ro-io", {
      kind: "argv",
      argv: ["get", "title", "--path", "out.txt"],
    });
    expect(noWrite.ok).toBe(false);
    expect(noWrite.error).toContain("not available on this session");
    await h.engine.closeSession("task-ro-io");

    await h.run(s, "cookies clear session_tok");
    const afterClear = await h.run(s, "cookies get --name session_tok");
    expect(afterClear).toContain("\n[]");
  });

  it("supports storage local|session get|set|delete|clear", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);

    const setOut = await h.run(
      s,
      'storage local set theme dark\nstorage session set draft "hello world"',
    );
    expect(setOut).toContain("✓ storage local set theme");
    expect(setOut).toContain("✓ storage session set draft");
    expect(setOut).not.toContain("dark");

    expect(await h.run(s, "storage local get theme")).toContain("\ndark");
    expect(await h.run(s, "storage session get")).toContain(
      '{"draft":"hello world"}',
    );

    await h.run(s, "storage local delete theme\nstorage session clear");
    expect(await h.run(s, "storage local get theme")).toContain("\n(none)");
    expect(await h.run(s, "storage session get")).toContain("\n{}");
  });

  it("supports wait --network, --load, --fn and get html|box", async () => {
    const s = session();
    const out = await h.run(
      s,
      `goto ${u("/misc")}
wait --load
wait --network
wait --fn "() => document.getElementById('late').textContent === 'Loaded later'" --timeout 3000
get html #late
get html #late --outer
get box #far`,
    );
    expect(out).toContain("✓ wait --load");
    expect(out).toContain("✓ wait --network");
    expect(out).toContain("✓ wait --fn");
    expect(out).toContain("Loaded later");
    expect(out).toContain('<p id="late">Loaded later</p>');
    const boxLine = out.split("\n").find((l) => l.startsWith('{"x":'));
    expect(boxLine).toBeTruthy();
    const box = JSON.parse(boxLine!);
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);

    expect(await h.run(s, 'wait --fn "() => false" --timeout 250')).toContain(
      "Timed out after 250 ms waiting for condition",
    );
  });

  it("supports multiline eval in DSL and argv/batch via runCommands", async () => {
    const s = session();
    await h.run(s, `goto ${u("/misc")}`);

    const dslOut = await h.run(
      s,
      `eval "() => {
  const heading = document.querySelector('h1').textContent;
  return heading + ':' + (2 + 3);
}"`,
    );
    expect(dslOut).toContain('"Misc:5"');

    const cliOut = await h.cli(s, {
      kind: "batch",
      steps: [
        {
          kind: "argv",
          argv: [
            "eval",
            `() => {\n  const a = 'ok';\n  const b = "!";\n  return a + b;\n}`,
          ],
        },
        { kind: "lines", input: "get title" },
      ],
    });
    expect(cliOut.ok).toBe(true);
    expect(cliOut.exitCode).toBe(0);
    expect(cliOut.steps[0].output).toBe('"ok!"');
    expect(cliOut.steps[1].output).toBe("Misc");
    expect(cliOut.page?.title).toBe("Misc");
  });
});
