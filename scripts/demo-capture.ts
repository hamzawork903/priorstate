/**
 * Capture real CLI output against the fake HubSpot, and draw it as the
 * animated terminal the README shows.
 *
 * This script exists for the same reason `bench.ts` does: a README that quotes
 * output nobody ran drifts away from the tool. Here the picture is generated
 * from the bytes the CLI actually wrote, so it cannot drift silently. Re-run
 * after changing anything the demo shows:
 *
 *   npx tsx scripts/demo-capture.ts
 *
 * Every record is invented and the server is the in-repo fake. No HubSpot
 * account is contacted. Lines that would carry a local path are dropped before
 * anything is drawn, and the result is checked for leftovers.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeHubSpot } from "../test/fakes/hubspot.js";
import { main, type Io } from "../src/cli.js";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "..", "assets", "demo.svg");

// ---- capture ---------------------------------------------------------------

/** A line of the session: either something typed, a comment, or output. */
interface Line {
  kind: "cmd" | "note" | "out" | "blank";
  text: string;
}

const session: Line[] = [];
const dir = await mkdtemp(join(tmpdir(), "priorstate-demo-"));

function note(text: string): void {
  session.push({ kind: "blank", text: "" }, { kind: "note", text: `# ${text}` });
}

async function run(args: string[], { show = true } = {}): Promise<void> {
  const lines: string[] = [];
  const io: Io = { out: (line) => lines.push(line), err: (line) => lines.push(line) };
  // `main` reports through `process.exitCode`, which is sticky. A real shell
  // gives each command a clean one; running them in one process does not.
  process.exitCode = undefined;
  const code = await main(["--config", join(dir, "priorstate.json"), ...args], io);
  process.exitCode = undefined;

  console.log(`\n$ priorstate ${args.join(" ")}`);
  for (const line of lines) console.log(line);
  console.log(`# exit ${String(code)}`);
  if (!show) return;

  session.push({ kind: "blank", text: "" }, { kind: "cmd", text: `$ priorstate ${args.join(" ")}` });
  for (const line of lines) {
    // The store lives in a temp directory, so every path here names this
    // machine and its user. None of that belongs in a published image.
    if (line.includes(dir) || line.toLowerCase().includes("users")) continue;
    session.push({ kind: "out", text: line });
  }
}

const fake = new FakeHubSpot();
fake.properties.deals = [{ name: "dealname" }, { name: "amount" }, { name: "dealstage" }];
await fake.start();

await writeFile(
  join(dir, "priorstate.json"),
  JSON.stringify({
    store: { path: join(dir, "store") },
    connectors: [{ kind: "hubspot", token: "${DEMO_TOKEN}", types: ["deals"], baseUrl: fake.url }],
  }),
);
process.env.DEMO_TOKEN = "pat-test-token";

try {
  await run(["init"], { show: false });

  fake.seedMany("deals", 400, (i) => ({
    dealname: `Acme renewal ${String(i + 1)}`,
    amount: String(10_000 + i * 25),
    dealstage: "contractsent",
  }));

  await run(["check"]);
  await run(["backup"]);

  // A version file is named for the second it was written, so the damage has
  // to land in a different second from the first backup.
  await new Promise((resolve) => setTimeout(resolve, 1100));

  for (let i = 1; i <= 300; i += 1) {
    fake.update(
      "deals",
      `deals-${String(i)}`,
      { amount: "0" },
      { sourceType: "AUTOMATION_PLATFORM", sourceId: "workflow:912", sourceLabel: "Renewal sync" },
    );
  }

  note("a workflow has just set amount to 0 on 300 of the 400 deals");
  await run(["backup", "--dry-run-alerts"]);
  note("every version is kept, so the old value is still readable");
  await run(["diff", "hubspot", "deals", "deals-1"]);
  await run(["verify"]);

  // ---- a real alert, captured off the wire ------------------------------
  //
  // alerts.json records only which findings were notified, so the only honest
  // way to show the payload is to receive one. A webhook target is stood up
  // on loopback and the tool is pointed at it; what it POSTs is written down
  // verbatim. Not displayed in the terminal picture — this run exists to
  // produce `assets/example-alert.md`.
  let delivered: { headers: Record<string, string>; body: string } | undefined;
  const hook = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      delivered = {
        headers: Object.fromEntries(
          Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : (v ?? "")]),
        ),
        body: Buffer.concat(chunks).toString("utf8"),
      };
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
  const address = hook.address();
  const hookUrl = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}/hook`;

  await writeFile(
    join(dir, "priorstate.json"),
    JSON.stringify({
      store: { path: join(dir, "store") },
      connectors: [
        { kind: "hubspot", token: "${DEMO_TOKEN}", types: ["deals"], baseUrl: fake.url },
      ],
      alerts: { webhook: { url: hookUrl }, minSeverity: "warning" },
    }),
  );

  await new Promise((resolve) => setTimeout(resolve, 1100));
  // A different kind of damage, so the captured alert is not the same finding
  // the terminal picture already shows.
  for (let i = 320; i <= 400; i += 1) fake.archive("deals", `deals-${String(i)}`);
  await run(["backup"], { show: false });
  await new Promise<void>((resolve) => hook.close(() => resolve()));

  const runsDir = join(dir, "store", "runs");
  const runIds = (await readdir(runsDir)).sort();
  const lastRun = runIds[runIds.length - 1] ?? "";
  const report = await readFile(join(runsDir, lastRun, "report.md"), "utf8");

  if (delivered === undefined) throw new Error("no webhook arrived: nothing to document");
  const parsed: unknown = JSON.parse(delivered.body);
  // The report records where the store is, and on this machine that is a temp
  // directory named after whoever ran the script. Replace any absolute path,
  // in either slash style and including Windows 8.3 short names, with one a
  // reader would plausibly have.
  const scrub = (text: string): string =>
    text
      .split(hookUrl)
      .join("https://hooks.example.com/your-webhook")
      .replace(/[A-Za-z]:\\[^\s`"]+|\/(?:home|Users|tmp|var|private)\/[^\s`"]+/g, "/srv/backups/crm");

  await writeFile(
    join(here, "..", "assets", "example-alert.md"),
    `# What an alert and a run report actually look like

Generated by \`npx tsx scripts/demo-capture.ts\` against the in-repo fake
HubSpot. Every record is invented and no account was contacted. The webhook
below was received by a real HTTP server on loopback, so this is the request
the tool sends, not a description of it.

The scenario: a portal of 400 deals. A workflow set \`amount\` to \`0\` on 300 of
them, and 81 more were archived.

## The webhook request

\`\`\`http
POST /hook HTTP/1.1
content-type: ${delivered.headers["content-type"] ?? ""}
user-agent: ${delivered.headers["user-agent"] ?? ""}
\`\`\`

\`\`\`json
${scrub(JSON.stringify(parsed, null, 2))}
\`\`\`

Note what is **not** in it: no field values, no record contents. Counts, field
names, actor labels and record ids only — so an alert can go to a shared
channel without carrying the CRM into it.

## The run report

Written to \`runs/<runId>/report.md\` in the store on every run, findings or not.

\`\`\`markdown
${scrub(report).trimEnd()}
\`\`\`
`,
  );
  const written = await readFile(join(here, "..", "assets", "example-alert.md"), "utf8");
  const stray = /[A-Za-z]:\\|\/home\/|\/Users\//.exec(written);
  if (stray !== null) throw new Error(`a local path reached the example: ${stray[0]}`);
  console.log(`# wrote assets/example-alert.md (${String(delivered.body.length)} byte payload)`);
} finally {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
}

// ---- draw ------------------------------------------------------------------

const COLS = 78;
const CH = 8.4; // advance width of the monospace stack at 14px
const LH = 22;
const PAD = 26;
const TOP = 46; // window chrome
const LOOP = 21; // seconds
const TYPE = 0.85; // how long a command takes to "type"
const STEP = 0.22; // gap between output lines
const HOLD = 2.6; // pause at the end before the loop restarts
const FADE = 0.7;

const C = {
  page: "#070b14",
  panel: "#0f172a",
  chrome: "#131f35",
  edge: "#1e293b",
  text: "#e2e8f0",
  dim: "#cbd5e1",
  muted: "#8295ad",
  prompt: "#64748b",
  accent: "#38bdf8",
  green: "#4ade80",
  amber: "#fbbf24",
  red: "#f87171",
};

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Wrap a long output line the way a terminal would, keeping the indent. */
function wrap(line: Line): Line[] {
  if (line.text.length <= COLS) return [line];
  const lead = /^\s*/.exec(line.text)?.[0] ?? "";
  const indent = `${lead}  `;
  const rows: string[] = [];
  let current = lead;
  for (const word of line.text.trim().split(" ")) {
    const next = current.trim() === "" ? current + word : `${current} ${word}`;
    if (next.length > COLS && current.trim() !== "") {
      rows.push(current);
      current = indent + word;
    } else current = next;
  }
  rows.push(current);
  return rows.map((text) => ({ kind: line.kind, text }));
}

const drawn = session.flatMap(wrap);
// A trailing prompt, so the blinking cursor has somewhere to sit.
drawn.push({ kind: "blank", text: "" }, { kind: "cmd", text: "$ " });
while (drawn[0]?.kind === "blank") drawn.shift();

const leak = drawn.find((l) => /[A-Za-z]:\\|\/home\/|\/Users\//i.test(l.text));
if (leak) throw new Error(`a local path reached the image: ${leak.text}`);

/** Colour one line as a list of [text, colour] runs. */
function runs(line: Line): [string, string][] {
  const t = line.text;
  if (line.kind === "note") return [[t, C.muted]];
  if (line.kind === "cmd") {
    const rest = t.slice(2);
    if (rest.trim() === "") return [["$ ", C.prompt]];
    const [, verb = "", tail = ""] = /^priorstate (\S+)(.*)$/.exec(rest) ?? [];
    return [
      ["$ ", C.prompt],
      ["priorstate ", C.accent],
      [verb, C.text],
      [tail, C.muted],
    ];
  }
  if (t.startsWith("ok ")) {
    return [
      ["ok", C.green],
      [t.slice(2), C.dim],
    ];
  }
  const marker = /^(\s*)(\[critical\]|\[info\])(.*)$/.exec(t);
  if (marker) {
    return [
      [marker[1] ?? "", C.dim],
      [marker[2] ?? "", marker[2] === "[critical]" ? C.red : C.amber],
      [marker[3] ?? "", C.dim],
    ];
  }
  const status = /^(\S+ {2})(complete|failed|partial)(.*)$/.exec(t);
  if (status) {
    return [
      [status[1] ?? "", C.muted],
      [status[2] ?? "", status[2] === "complete" ? C.green : C.red],
      [status[3] ?? "", C.text],
    ];
  }
  if (/^\s*- /.test(t)) return [[t, C.red]];
  if (/^\s*\+ /.test(t)) return [[t, C.green]];
  if (t.startsWith("No problems found")) return [[t, C.green]];
  return [[t, C.dim]];
}

// When each line arrives.
let at = 0.5;
const start = drawn.map((line) => {
  const was = at;
  if (line.kind === "cmd") at += TYPE + 0.35;
  else if (line.kind === "note") at += 0.7;
  else if (line.kind === "out") at += STEP;
  return was;
});
const total = at + HOLD;
if (total > LOOP) {
  throw new Error(`the session needs ${total.toFixed(1)}s but the loop is ${String(LOOP)}s`);
}

const pct = (seconds: number): string => ((seconds / LOOP) * 100).toFixed(3);
const fadeAt = LOOP - FADE;

const keyframes: string[] = [];
const body: string[] = [];

drawn.forEach((line, i) => {
  if (line.kind === "blank") return;
  const y = TOP + PAD + LH * i + 14;
  const t0 = start[i] ?? 0;
  const name = `l${String(i)}`;

  if (line.kind === "cmd") {
    keyframes.push(
      `@keyframes ${name}{0%,${pct(t0)}%{opacity:0;clip-path:inset(0 100% 0 0)}` +
        `${pct(t0 + 0.01)}%{opacity:1;clip-path:inset(0 100% 0 0)}` +
        `${pct(t0 + TYPE)}%,${pct(fadeAt)}%{opacity:1;clip-path:inset(0 -3px 0 0)}` +
        `100%{opacity:0;clip-path:inset(0 -3px 0 0)}}`,
    );
  } else {
    keyframes.push(
      `@keyframes ${name}{0%,${pct(t0)}%{opacity:0;transform:translateY(5px)}` +
        `${pct(t0 + 0.28)}%,${pct(fadeAt)}%{opacity:1;transform:translateY(0)}` +
        `100%{opacity:0;transform:translateY(0)}}`,
    );
  }

  const spans = runs(line)
    .filter(([text]) => text !== "")
    .map(([text, fill]) => `<tspan fill="${fill}">${esc(text)}</tspan>`)
    .join("");
  body.push(
    `<text x="${String(PAD)}" y="${String(y)}" xml:space="preserve" ` +
      `style="animation:${name} ${String(LOOP)}s infinite both">${spans}</text>`,
  );
});

const cursorIndex = drawn.length - 1;
const cursorY = TOP + PAD + LH * cursorIndex + 2;
const cursorShown = start[cursorIndex] ?? 0;
keyframes.push(
  `@keyframes cursor{0%,${pct(cursorShown)}%{opacity:0}` +
    `${pct(cursorShown + 0.01)}%,${pct(fadeAt)}%{opacity:1}100%{opacity:0}}`,
  "@keyframes blink{0%,45%{opacity:1}50%,100%{opacity:0}}",
);

const height = TOP + PAD * 2 + LH * drawn.length;
const width = 920;
const label =
  "Terminal session: priorstate notices that a workflow set the amount to zero on " +
  "300 of 400 deals, and the previous value is still readable in the store.";

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}" viewBox="0 0 ${String(width)} ${String(height)}" role="img" aria-label="${label}">
<title>priorstate: a bulk overwrite caught, with the old value still readable</title>
<style>
text{font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;font-size:14px}
.chrome{font-size:12.5px;fill:${C.muted}}
.cursor{animation:cursor ${String(LOOP)}s infinite both}
.cursor rect{animation:blink 1.06s step-end infinite}
@media (prefers-reduced-motion:reduce){text,.cursor,.cursor rect{animation:none!important;opacity:1!important;clip-path:none!important}}
${keyframes.join("\n")}
</style>
<rect width="${String(width)}" height="${String(height)}" rx="12" fill="${C.page}"/>
<rect x="0.5" y="0.5" width="${String(width - 1)}" height="${String(height - 1)}" rx="11.5" fill="${C.panel}" stroke="${C.edge}"/>
<path d="M0.5 12a11.5 11.5 0 0 1 11.5-11.5h${String(width - 24)}a11.5 11.5 0 0 1 11.5 11.5v${String(TOP - 12)}H0.5z" fill="${C.chrome}"/>
<line x1="0.5" y1="${String(TOP)}" x2="${String(width - 0.5)}" y2="${String(TOP)}" stroke="${C.edge}"/>
<circle cx="24" cy="23" r="5.5" fill="${C.red}"/><circle cx="44" cy="23" r="5.5" fill="${C.amber}"/><circle cx="64" cy="23" r="5.5" fill="${C.green}"/>
<text class="chrome" x="${String(width / 2)}" y="27" text-anchor="middle">priorstate — recorded against the in-repo fake HubSpot, synthetic records</text>
${body.join("\n")}
<g class="cursor"><rect x="${String(PAD + CH * 2)}" y="${String(cursorY)}" width="${String(CH)}" height="17" fill="${C.accent}"/></g>
</svg>
`;

await writeFile(outPath, svg);
console.log(`\n# wrote ${outPath}`);
console.log(`# ${String(drawn.length)} lines, ${total.toFixed(1)}s of a ${String(LOOP)}s loop`);
