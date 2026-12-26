import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";
import { inject } from "postject";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
const BUILD_DIR = path.join(ROOT_DIR, "build");
const ENTRY_POINT = path.join(ROOT_DIR, "src", "cli.ts");
const WORKER_ENTRY_POINT = path.join(ROOT_DIR, "src", "imageCompressWorker.ts");
const SEA_SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

const binaryName = process.platform === "win32" ? "pocket-harness.exe" : "pocket-harness";
const outputPath = path.join(BUILD_DIR, binaryName);

function runCommand(command, args, options = {}) {
  execFileSync(command, args, {
    stdio: "inherit",
    ...options,
  });
}

function tryRemoveWindowsSignature(binaryPath) {
  try {
    execFileSync("signtool", ["remove", "/s", binaryPath], { stdio: "ignore" });
  } catch {
    // signtool is optional; Node SEA injection still succeeds without removing the signature.
  }
}

function thinMacUniversalBinary(binaryPath) {
  let archsOutput;
  try {
    archsOutput = execFileSync("lipo", ["-archs", binaryPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return;
  }
  const archs = archsOutput.split(/\s+/u).filter(Boolean);
  if (archs.length <= 1) return;

  const targetArch = process.arch === "arm64" ? "arm64" : "x86_64";
  const thinPath = `${binaryPath}.thin`;
  runCommand("lipo", ["-thin", targetArch, binaryPath, "-output", thinPath]);
  fs.renameSync(thinPath, binaryPath);
}

function tryRemoveMacSignature(binaryPath) {
  try {
    execFileSync("codesign", ["--remove-signature", binaryPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr =
      error && typeof error === "object" && "stderr" in error && error.stderr
        ? String(error.stderr)
        : "";
    if (/not signed at all/iu.test(stderr)) {
      return;
    }
    throw error;
  }
}

function assertBinaryHasSeaFuse(binaryPath) {
  const binary = fs.readFileSync(binaryPath);
  if (!binary.includes(Buffer.from(SEA_SENTINEL_FUSE, "utf8"))) {
    throw new Error(
      `The current Node.js binary (${process.execPath}) does not contain the Node SEA sentinel fuse. ` +
        `This commonly happens with Linux distribution Node packages built against a shared libnode. ` +
        `Use a standalone Node.js build (for example from nodejs.org, nvm, fnm, or mise) to compile.`,
    );
  }
}

async function compile() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compile-"));
  const bundlePath = path.join(tempDir, "cli.cjs");
  const workerBundlePath = path.join(tempDir, "imageCompressWorker.cjs");
  const blobPath = path.join(tempDir, "sea-prep.blob");
  const seaConfigPath = path.join(tempDir, "sea-config.json");
  const stagedBinaryPath = path.join(tempDir, binaryName);

  try {
    await esbuild.build({
      entryPoints: [ENTRY_POINT],
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      outfile: bundlePath,
      logLevel: "warning",
      logOverride: {
        "empty-import-meta": "silent",
      },
    });
    await esbuild.build({
      entryPoints: [WORKER_ENTRY_POINT],
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      outfile: workerBundlePath,
      logLevel: "warning",
      logOverride: {
        "empty-import-meta": "silent",
      },
    });

    const seaConfig = {
      main: bundlePath,
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useCodeCache: true,
      assets: {
        "imageCompressWorker.cjs": workerBundlePath,
        "webp_dec.wasm": path.join(ROOT_DIR, "node_modules", "@jsquash", "webp", "codec", "dec", "webp_dec.wasm"),
        "avif_dec.wasm": path.join(ROOT_DIR, "node_modules", "@jsquash", "avif", "codec", "dec", "avif_dec.wasm"),
        "jxl_dec.wasm": path.join(ROOT_DIR, "node_modules", "@jsquash", "jxl", "codec", "dec", "jxl_dec.wasm"),
      },
    };
    fs.writeFileSync(seaConfigPath, `${JSON.stringify(seaConfig, null, 2)}\n`, "utf8");

    runCommand(process.execPath, ["--experimental-sea-config", seaConfigPath], {
      stdio: "pipe",
    });

    fs.copyFileSync(process.execPath, stagedBinaryPath);
    if (process.platform !== "win32") {
      fs.chmodSync(stagedBinaryPath, 0o755);
    }

    if (process.platform === "darwin") {
      thinMacUniversalBinary(stagedBinaryPath);
      tryRemoveMacSignature(stagedBinaryPath);
    } else if (process.platform === "win32") {
      tryRemoveWindowsSignature(stagedBinaryPath);
    }

    assertBinaryHasSeaFuse(stagedBinaryPath);

    const blob = fs.readFileSync(blobPath);
    await inject(stagedBinaryPath, "NODE_SEA_BLOB", blob, {
      sentinelFuse: SEA_SENTINEL_FUSE,
      ...(process.platform === "darwin" ? { machoSegmentName: "NODE_SEA" } : {}),
    });

    if (process.platform === "darwin") {
      runCommand("codesign", ["--sign", "-", stagedBinaryPath]);
    } else if (process.platform !== "win32") {
      fs.chmodSync(stagedBinaryPath, 0o755);
    }

    fs.mkdirSync(BUILD_DIR, { recursive: true });
    try {
      if (process.platform === "win32") {
        fs.copyFileSync(stagedBinaryPath, outputPath);
      } else {
        const atomicTarget = path.join(BUILD_DIR, `.${binaryName}.${process.pid}.tmp`);
        try {
          fs.copyFileSync(stagedBinaryPath, atomicTarget);
          fs.chmodSync(atomicTarget, 0o755);
          fs.renameSync(atomicTarget, outputPath);
        } catch (error) {
          fs.rmSync(atomicTarget, { force: true });
          throw error;
        }
      }
    } catch (error) {
      if (process.platform === "win32" && error && typeof error === "object" && "code" in error && (error.code === "EBUSY" || error.code === "EPERM")) {
        throw new Error(
          `Cannot overwrite ${outputPath} because it is currently running. Close it and run the compile script again.`,
        );
      }
      throw error;
    }

    const sizeMb = (fs.statSync(outputPath).size / (1024 * 1024)).toFixed(1);
    process.stdout.write(`Compiled ${path.relative(ROOT_DIR, outputPath)} (${sizeMb} MB)\n`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

compile().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Compile failed: ${message}\n`);
  process.exitCode = 1;
});
