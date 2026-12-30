// Runs the real CLI in throwaway git repos with fixed dates, and compares what
// it builds with the saved output in tests/expected/. After an intended change,
// rewrite those files with: UPDATE_EXPECTED=1 npm test
// (fflate's compressed bytes can move with its version, so zips are compared
// by their unpacked content, not by hash)
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { strFromU8, unzipSync } from "fflate";
import YAML from "yaml";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "bin", "stash-pkg.mjs");
const TMP = path.join(HERE, "..", ".tmp");
fs.mkdirSync(TMP, { recursive: true });
const temp = fs.mkdtempSync(path.join(TMP, "test-"));
fs.writeFileSync(path.join(temp, "gitconfig"), "");
after(() => fs.rmSync(temp, { recursive: true, force: true }));

// a source repo; commit() dates each commit a day after the last
function source(kind) {
  const root = fs.mkdtempSync(path.join(temp, `${kind}-`));
  let day = 0;
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: path.join(temp, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const write = (files) => {
    for (const [name, text] of Object.entries(files)) {
      const f = path.join(root, name);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, text);
    }
  };
  const commit = (message, files) => {
    write(files);
    env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `2026-01-${String(++day).padStart(2, "0")}T12:00:00Z`;
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  write({ "package.json": JSON.stringify({ stashPackages: kind }), ".gitignore": "_site/\n" });
  return { root, git, write, commit, run };
}

const readme = "# X\n\n## Use case\n\nTests.\n\n## Requirements and configuration\n\nNone.\n";

// index.yml with each zip's hash checked and replaced by the files inside
function built(repo) {
  const site = path.join(repo.root, "_site");
  const index = YAML.parse(fs.readFileSync(path.join(site, "index.yml"), "utf8"));
  return index.map(({ sha256, ...entry }) => {
    const zip = fs.readFileSync(path.join(site, entry.path));
    assert.equal(crypto.createHash("sha256").update(zip).digest("hex"), sha256);
    const files = Object.entries(unzipSync(zip)).map(([name, data]) => [name, strFromU8(data)]);
    return { ...entry, files: Object.fromEntries(files) };
  });
}

function matches(name, actual) {
  const file = path.join(HERE, "expected", `${name}.json`);
  if (process.env.UPDATE_EXPECTED) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(actual, null, 2)}\n`);
  }
  assert.deepEqual(actual, JSON.parse(fs.readFileSync(file, "utf8")));
}

const pluginYml = (name, extra = "") => `name: ${name}\ndescription: A ${name}\n${extra}ui:\n  javascript:\n    - main.js\n`;

function pluginRepo() {
  const r = source("plugin");
  r.commit("feat: add both", {
    "plugins/Alpha/Alpha.yml": pluginYml("Alpha", "url: https://example.com/alpha\n"),
    "plugins/Alpha/main.js": "console.log(1);\n",
    "plugins/Alpha/README.md": readme,
    "plugins/Alpha/CHANGELOG.md": "# Changelog\n\n## 1.0.0\n\n- By hand.\n",
    "plugins/Alpha/.hidden": "left out\n",
    "plugins/Beta/Beta.yml": `# requires: Alpha\n${pluginYml("Beta")}`,
    "plugins/Beta/main.js": "console.log(2);\n",
    "plugins/Beta/README.md": readme,
  });
  r.git("tag", "Alpha/v1.0.0");
  return r;
}

describe("build", () => {
  test("plugins: tags, bumps, generated changelog, requires, maintenance", () => {
    const r = pluginRepo();
    r.commit("fix(Alpha): count once (#2)", { "plugins/Alpha/main.js": "console.log(3);\n" });
    r.commit("feat(Alpha): more (#3)\n\n## Changelog\n\n- Counts more.\n- Faster.\n\n## Validation\n\nNone", {
      "plugins/Alpha/main.js": "console.log(4);\n",
    });
    r.git("tag", "Beta/v0.1.0");
    // maintenance ships, but moves neither Beta's version nor its date
    r.commit("docs(Beta): reword (#4)", { "plugins/Beta/README.md": `${readme}\nMore.\n` });
    const b = r.run("build");
    assert.equal(b.code, 0, b.err);
    matches("plugins", built(r));

    // the same source builds the same bytes
    const site = path.join(r.root, "_site");
    const bytes = () => fs.readdirSync(site).sort().map((f) => [f, fs.readFileSync(path.join(site, f), "base64")]);
    const first = bytes();
    assert.equal(r.run("build").code, 0);
    assert.deepEqual(bytes(), first);
  });

  test("scrapers: version from the changelog, yml left as it is", () => {
    const r = source("scraper");
    r.commit("feat: add Site", {
      "scrapers/Site/Site.yml": "name: Site\nsceneByURL:\n  - action: scrapeXPath\n    url:\n      - example.com\n    scraper: s\nxPathScrapers:\n  s:\n    scene:\n      Title: //h1\n",
      "scrapers/Site/README.md": readme,
      "scrapers/Site/CHANGELOG.md": "# Changelog\n\n## 2.1.0\n\n- By hand.\n",
    });
    const b = r.run("build");
    assert.equal(b.code, 0, b.err);
    matches("scrapers", built(r));
  });

  test("themes", () => {
    const r = source("theme");
    r.commit("feat: add Dark", {
      "themes/Dark/Dark.yml": "name: Dark\ndescription: >-\n  A dark\n  theme\nui:\n  css:\n    - dark.css\n",
      "themes/Dark/dark.css": ":root { --stash-bg: #000; }\n",
      "themes/Dark/README.md": readme,
    });
    const b = r.run("build");
    assert.equal(b.code, 0, b.err);
    matches("themes", built(r));
  });

  test("a repo with no packages builds an empty index", () => {
    const r = source("plugin");
    r.commit("chore: start", {});
    assert.equal(r.run("build").code, 0);
    assert.deepEqual(built(r), []);
  });
});

describe("plan and tag-releases", () => {
  for (const [title, line] of [
    ["fix(Alpha): a", "Alpha: 1.0.0 -> 1.0.1 (patch)"],
    ["feat(Alpha): a", "Alpha: 1.0.0 -> 1.1.0 (minor)"],
    ["feat(Alpha)!: a", "Alpha: 1.0.0 -> 2.0.0 (major)"],
    ["docs(Alpha): a", "Alpha: stays 1.0.0 (maintenance only; ships with its next fix or feature)"],
  ]) {
    test(title, () => {
      const r = pluginRepo();
      const base = r.git("rev-parse", "HEAD");
      r.commit("wip", { "plugins/Alpha/main.js": "console.log(5);\n" });
      assert.equal(r.run("plan", base, title).out.trim(), line);
    });
  }

  test("tags each release once", () => {
    const r = pluginRepo();
    r.commit("fix(Alpha): a", { "plugins/Alpha/main.js": "console.log(5);\n" });
    assert.equal(r.run("tag-releases").out, "tagged Alpha/v1.0.1\ntagged Beta/v0.1.0\n");
    assert.equal(r.run("tag-releases").out, "");
  });
});

describe("rejects", () => {
  const cases = {
    "a version in the yml": ["plugin", { "plugins/A/A.yml": "name: A\ndescription: A\nversion: 1.0.0\n" }, /remove "version" from A\.yml/],
    "a missing ui file": ["plugin", { "plugins/A/A.yml": pluginYml("A") }, /ui\.javascript file not found: main\.js/],
    "a javascript syntax error": ["plugin", { "plugins/A/A.yml": pluginYml("A"), "plugins/A/main.js": "let = ;\n" }, /syntax error in main\.js/],
    "an unknown dependency": ["plugin", { "plugins/A/A.yml": "# requires: Nope\nname: A\ndescription: A\n" }, /"Nope" is not a plugin in this repo/],
    "a yml not named after its folder": ["plugin", { "plugins/A/B.yml": "name: A\n" }, /missing A\.yml/],
    "an unknown scraper key": ["scraper", { "scrapers/A/A.yml": "name: A\nversion: 1\n" }, /unknown top-level key "version"/],
    "a theme with no stylesheet": ["theme", { "themes/A/A.yml": "name: A\ndescription: A\n" }, /"ui\.css" must list at least one stylesheet/],
  };
  for (const [name, [kind, files, message]] of Object.entries(cases)) {
    test(name, () => {
      const r = source(kind);
      r.commit("feat: a", files);
      const b = r.run("build");
      assert.equal(b.code, 1);
      assert.match(b.err, message);
      assert.equal(fs.existsSync(path.join(r.root, "_site")), false);
    });
  }

  test("a PR title that is not a Conventional Commit", () => {
    const r = source("plugin");
    assert.equal(r.run("check-title", "Fix things").code, 1);
    assert.equal(r.run("check-title", "fix(Alpha): things").code, 0);
  });
});
