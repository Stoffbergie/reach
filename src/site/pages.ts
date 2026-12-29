const SOURCE_URL = "https://github.com/Stoffbergie/reach";
const TAGLINE = "Run commands on remote machines over HTTPS.";

const STYLE = `
:root{--bg:#fafafa;--fg:#171717;--muted:#737373;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0a;--fg:#ededed;--muted:#8f8f8f}}
*{box-sizing:border-box;margin:0;padding:0}
html{background:var(--bg);color:var(--fg);font:14px/1.7 ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;-webkit-text-size-adjust:100%}
body{max-width:52rem;margin:0 auto;padding:14vh 1.5rem 6rem}
a{color:inherit;text-decoration-color:var(--muted);text-underline-offset:3px}
header{margin-bottom:3.5rem;display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.5rem 1.5rem}
header .brand{display:flex;align-items:baseline;gap:.5rem;color:var(--muted);white-space:nowrap}
header .brand a{text-decoration:none}
header .brand .current{color:var(--fg);font-weight:600}
header nav{color:var(--muted)}
h1{font-size:1rem;font-weight:600;overflow-wrap:anywhere}
h2{margin:3rem 0 .75rem;color:var(--muted);font-size:.75rem;font-weight:400;letter-spacing:.08em;text-transform:uppercase}
p{color:var(--muted)}
dt,code{font:inherit;overflow-wrap:anywhere;user-select:all}
footer{margin-top:4rem}
.commands{display:grid;grid-template-columns:minmax(0,1fr) 14.5rem;gap:.8rem 2rem}
.commands dd{margin:0;color:var(--muted)}
details{margin-top:2.5rem}
summary{color:var(--muted);cursor:pointer}
details p{margin-top:2rem}
@media(max-width:600px){.commands{grid-template-columns:1fr;gap:0}.commands dd{margin-bottom:1rem}}
:focus-visible{outline:2px solid var(--fg);outline-offset:3px}
`;

type Row = [command: string, label: string, description: string];
type Section = { title: string; rows: Row[] };

export function startCommands(origin: string): { sh: string; powershell: string } {
  return { sh: `curl -sS ${origin} | sh`, powershell: `irm ${origin} | iex` };
}

function usage(origin: string): Section[] {
  const { sh, powershell } = startCommands(origin);
  return [
    {
      title: "On the target",
      rows: [
        [sh, "macOS and Linux", "Run this on the machine you want to reach. It prints an 8-character session code and copies it to the clipboard. Ctrl+C stops the agent and ends the session."],
        [powershell, "Windows PowerShell", "The same agent for PowerShell. Commands you send run as PowerShell, not sh."]
      ]
    },
    {
      title: "From anywhere",
      rows: [
        [
          `curl -X POST ${origin}/prepare`,
          "Prepare a connection",
          "Makes the code before anyone is at the machine and prints the line to send them. The link works once, within 24 hours. It contains the code, so send it privately. Commands you send before they run it wait, and start the moment the machine connects."
        ],
        [
          `curl ${origin}/<code> -d pwd`,
          "Run a command",
          'Returns stdout then stderr exactly as written, binary included, with the exit code in the X-Exit-Code header. A command that runs out of time returns exit code 124 with "Command timed out after N seconds" on stderr. Use --data-raw if the command starts with @. Commands run one at a time. Sent together they can run in any order, so wait for each answer when the order matters.'
        ],
        [
          `curl ${origin}/<code>`,
          "Check the session",
          "Returns JSON with code, shell (sh or powershell), platform, connected, waiting (prepared, nobody has connected yet) and expiresAt. Check shell before choosing command syntax."
        ],
        [`curl -X DELETE ${origin}/<code>`, "End the session", "The agent exits. Sessions also end on their own after 2 hours."]
      ]
    },
    {
      title: "More",
      rows: [
        [`curl '${origin}/<code>?cwd=/tmp&timeout=10' -d ls`, "cwd and timeout", "Run in a working directory. The timeout is 1 to 50 seconds and defaults to 30."],
        [
          `curl ${origin}/<code> --data-binary @deploy.sh`,
          "Run a script file",
          "Sends the file as one command. It runs in sh, or in PowerShell on a PowerShell machine, without stdin. For a bash script, or a script that reads input, use the recipe in the guide. --data-binary keeps newlines, which -d strips. For a command with quotes in it, sent from sh or bash: use --data-binary @- <<'EOF' in place of --data-binary @deploy.sh, write the command on the next lines, then EOF on a line of its own."
        ],
        [`curl ${origin}/<code> -H 'Accept: application/json' -d 'npm test'`, "Get JSON back", 'Returns {"exitCode": 0, "stdout": "...", "stderr": "..."} with stdout and stderr kept apart.'],
        [
          `curl ${origin}/<code> -H 'Content-Type: application/json' -d '{"command":"ls","cwd":"/tmp","timeout":10}'`,
          "Send JSON",
          "Send the command, working directory and timeout as JSON instead of a raw body and query string."
        ]
      ]
    }
  ];
}

const RECIPES =
  '"Connect the moment someone runs your line", "Run a long job", "Send quotes safely", "Run a bash script", "Send a file", "Fetch a file, or large output", "Call it from Python", "Work with a PowerShell machine".';

const LIMITS =
  "Sessions last 2 hours from when the machine connects. Commands up to 64 KB, output up to 1 MB. Errors are plain text: 404 unknown or expired session, 410 ended, 413 too large, 429 more than 300 lookups a minute, 503 machine not connected or busy (the command did not run), 504 no result in time (it may have run). The code is the only key, so end the session when you're done.";

export function scriptUsage(origin: string, comment: string): string {
  const lines = [`reach: ${TAGLINE}`, "", `Full guide: ${origin}/llms.txt`, `Its recipes: ${RECIPES}`, ""];
  for (const section of usage(origin)) {
    lines.push(section.title.toUpperCase());
    for (const [command, , description] of section.rows) lines.push(`  ${command}`, `      ${description}`);
    lines.push("");
  }
  lines.push(LIMITS);
  return lines.map((line) => `${comment} ${line}`.trimEnd()).join("\n");
}

export function homePage(origin: string): string {
  const sections = usage(origin).map((section) => {
    const rows = section.rows.map(([command, label, description]) => `<dt>${escapeHtml(command)}</dt><dd>${escapeHtml(label)}<span hidden> ${escapeHtml(description)}</span></dd>`).join("");
    return `<h2>${section.title}</h2><dl class="commands">${rows}</dl>`;
  });
  return layout(
    `reach · ${TAGLINE}`,
    `<h1>${TAGLINE}</h1>
${sections.slice(0, 2).join("")}
<details><summary>More options</summary>${sections.slice(2).join("")}<p>${escapeHtml(LIMITS)}</p></details>
<footer><p><a href="${SOURCE_URL}">Source</a> · <a href="/llms.txt">Agent guide</a></p></footer>
<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "WebSite", name: "reach", url: `${origin}/`, description: TAGLINE })}</script>`,
    {
      description: TAGLINE,
      url: `${origin}/`,
      image: `${origin}/social/reach.png`,
      index: true
    }
  );
}

export function joinPage(link: string): string {
  const { sh, powershell } = startCommands(link);
  const description = "Someone wants to run commands on this machine.";
  return layout(
    "Connect this machine · reach",
    `<h1>Connect this machine</h1>
<p>Run one line in a terminal and leave it open. Whoever sent you this link can then run commands on this machine as you, for up to 2 hours. Only do this if you trust them. Ctrl+C stops it.</p>
<h2>Run one of these</h2><dl class="commands"><dt>${escapeHtml(sh)}</dt><dd>macOS and Linux</dd><dt>${escapeHtml(powershell)}</dt><dd>Windows PowerShell</dd></dl>`,
    { description }
  );
}

export function notFoundPage(): string {
  return layout(
    "Not found · reach",
    `<h1>Not found</h1>
<p>No shell answers at this address.</p>`,
    { description: "No shell answers at this address." }
  );
}

function layout(title: string, body: string, metadata: { description: string; url?: string; image?: string; index?: boolean }): string {
  const social =
    metadata.url && metadata.image
      ? `<link rel="canonical" href="${escapeHtml(metadata.url)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="reach">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(metadata.description)}">
<meta property="og:url" content="${escapeHtml(metadata.url)}">
<meta property="og:image" content="${escapeHtml(metadata.image)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${escapeHtml(TAGLINE)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(metadata.description)}">
<meta name="twitter:image" content="${escapeHtml(metadata.image)}">`
      : "";
  return `<!doctype html>
<html lang="en" prefix="og: https://ogp.me/ns#">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(metadata.description)}">
<meta name="robots" content="${metadata.index ? "index, follow" : "noindex, nofollow"}">
${social}
<link rel="alternate" type="text/markdown" href="/llms.txt">
<link rel="icon" href="/favicon.png" type="image/png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${STYLE}</style>
</head>
<body>
<header><div class="brand"><a href="https://stoff.dev">stoff.dev</a><span>/</span><a class="current" href="/">reach</a></div><nav aria-label="Other tools"><a href="https://keep.stoff.dev">keep</a> · <a href="https://site.stoff.dev">site</a> · <a href="https://beam.stoff.dev">beam</a> · <a href="https://hook.stoff.dev">hook</a></nav></header>
<main>
${body}
</main>
</body>
</html>`;
}

const HTML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ENTITIES[character]);
}
