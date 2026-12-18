// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseAppManifestV2 } from "@nimiplatform/app-tools/vite";
import { hostedWebViteConfig, packHostedWeb } from "@nimiplatform/app-tools/web/release";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const rspackBin = path.join(rootDir, "node_modules", "@rspack", "cli", "bin", "rspack.js");
const buildPluginsScript = path.join(rootDir, "scripts", "build-plugins.mjs");

const { values } = parseArgs({
    options: {
        target: { type: "string", default: "desktop" },
    },
});

const target = values.target || "desktop";
if (!["desktop", "web", "web-release"].includes(target)) {
    throw new Error(`Unsupported build target "${target}". Expected desktop, web, or web-release.`);
}

const isWeb = target === "web" || target === "web-release";
const outDir = path.join(rootDir, isWeb ? "dist-web" : path.join("dist", "renderer"));

const childEnv = {
    ...process.env,
    NODE_ENV: "production",
    NIMI_BUILD_TARGET: target,
    ...(isWeb ? { NIMI_APP_CARRIER: "web" } : {}),
};

execFileSync(process.execPath, [rspackBin, "build"], {
    cwd: rootDir,
    stdio: "inherit",
    env: childEnv,
});

execFileSync(process.execPath, [buildPluginsScript, "--output", path.join(outDir, "plugins")], {
    cwd: rootDir,
    stdio: "inherit",
    env: childEnv,
});

if (target === "web-release") {
    const manifest = parseAppManifestV2(readFileSync(path.join(rootDir, "nimi.app.yaml"), "utf8"));
    const releaseConfig = hostedWebViteConfig(manifest, process.env, "same-origin-cookie", {
        root: rootDir,
        outDir,
    });
    const emittedFiles = [];
    const plugin = releaseConfig.plugins?.[0];
    if (plugin?.generateBundle) {
        plugin.generateBundle.call({
            emitFile(asset) {
                emittedFiles.push(asset);
            },
        });
    }
    for (const asset of emittedFiles) {
        const dest = path.join(outDir, asset.fileName);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, asset.source);
    }
    if (process.env.NIMI_WEB_ARCHIVE) {
        await packHostedWeb(outDir, process.env.NIMI_WEB_ARCHIVE, { root: rootDir });
    }
}
