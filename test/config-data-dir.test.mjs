import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

test("JSON dataDir is honored, validated, and overridden by the environment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-config-data-dir-"));
  try {
    const dist = path.join(root, "dist");
    const home = path.join(root, "home");
    fs.mkdirSync(dist);
    fs.mkdirSync(home);
    const originalDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
    for (const file of ["config.js", "version.js"]) fs.copyFileSync(path.join(originalDist, file), path.join(dist, file));
    fs.cpSync(path.join(originalDist, "config"), path.join(dist, "config"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
    const script = `import { loadConfig } from ${JSON.stringify(pathToFileURL(path.join(dist, "config.js")).href)}; console.log(JSON.stringify(loadConfig()));`;
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.POCKET_HARNESS_DATA_DIR;
    delete env.POCKET_HARNESS_NO_CONFIG;
    delete env.POCKET_HARNESS_API_STYLE;
    delete env.POCKET_HARNESS_MODEL;
    const run = (override = {}) => {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...env, ...override }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ dataDir: "chosen-data", apiStyle: "responses", model: "file-model" }));
    assert.equal(run().config.dataDir, path.join(home, "chosen-data"));
    assert.equal(run().config.apiStyle, "responses");
    assert.equal(run({ POCKET_HARNESS_DATA_DIR: path.join(root, "override") }).config.dataDir, path.join(root, "override"));

    const skipped = run({ POCKET_HARNESS_NO_CONFIG: "1" });
    assert.deepEqual(skipped.sources, []);
    assert.equal(skipped.config.apiStyle, "chat");
    assert.notEqual(skipped.config.model, "file-model");
    assert.equal(skipped.config.dataDir, path.join(home, ".pocket-harness"));

    // A git clone at ~/pocket-harness without a sessions subfolder still uses ~/.pocket-harness.
    fs.mkdirSync(path.join(home, "pocket-harness", ".git"), { recursive: true });
    assert.equal(run({ POCKET_HARNESS_NO_CONFIG: "1" }).config.dataDir, path.join(home, ".pocket-harness"));

    // Existing ~/pocket-harness/sessions is preserved until ~/.pocket-harness/sessions exists.
    fs.mkdirSync(path.join(home, "pocket-harness", "sessions"), { recursive: true });
    assert.equal(run({ POCKET_HARNESS_NO_CONFIG: "1" }).config.dataDir, path.join(home, "pocket-harness"));

    fs.mkdirSync(path.join(home, ".pocket-harness", "sessions"), { recursive: true });
    assert.equal(run({ POCKET_HARNESS_NO_CONFIG: "1" }).config.dataDir, path.join(home, ".pocket-harness"));

    const invalidNoConfig = run({ POCKET_HARNESS_NO_CONFIG: "maybe" });
    assert.ok(invalidNoConfig.issues.some((issue) => issue.includes("POCKET_HARNESS_NO_CONFIG")));

    const programmaticScript = `import { loadConfig } from ${JSON.stringify(pathToFileURL(path.join(dist, "config.js")).href)}; console.log(JSON.stringify(loadConfig({ noConfig: true })));`;
    const programmaticResult = spawnSync(process.execPath, ["--input-type=module", "-e", programmaticScript], { env, encoding: "utf8" });
    assert.equal(programmaticResult.status, 0, programmaticResult.stderr);
    const programmatic = JSON.parse(programmaticResult.stdout);
    assert.deepEqual(programmatic.sources, []);
    assert.equal(programmatic.config.apiStyle, "chat");

    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ dataDir: 123 }));
    assert.ok(run().issues.some((issue) => issue.includes("POCKET_HARNESS_DATA_DIR must be a string")));

    const trusted = run({ POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: JSON.stringify([path.join(root, "one"), path.join(root, "two")]) });
    assert.deepEqual(trusted.config.trustedExtensionDirs, [path.join(root, "one"), path.join(root, "two")]);
    const badTrusted = run({ POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: "[not valid json" });
    assert.ok(badTrusted.issues.some((issue) => issue.includes("POCKET_HARNESS_TRUSTED_EXTENSION_DIRS")));

    fs.writeFileSync(path.join(root, ".env"), "DOTENV_SECRET_KEY=top-secret\nPOCKET_HARNESS_API_KEY=dotenv-api-key\n");
    const envScript = `import { loadConfig, buildChildEnv } from ${JSON.stringify(pathToFileURL(path.join(dist, "config.js")).href)}; loadConfig(); console.log(JSON.stringify(buildChildEnv()));`;
    const childEnvResult = spawnSync(process.execPath, ["--input-type=module", "-e", envScript], {
      env: { ...env, POCKET_HARNESS_EXTRA_HEADERS: '{"X-Key":"secret"}', KEEP_ME: "yes" },
      encoding: "utf8",
    });
    assert.equal(childEnvResult.status, 0, childEnvResult.stderr);
    const scrubbed = JSON.parse(childEnvResult.stdout);
    assert.equal(scrubbed.POCKET_HARNESS_API_KEY, undefined);
    assert.equal(scrubbed.POCKET_HARNESS_EXTRA_HEADERS, undefined);
    assert.equal(scrubbed.DOTENV_SECRET_KEY, undefined);
    assert.equal(scrubbed.KEEP_ME, "yes");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
