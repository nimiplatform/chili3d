import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "@rstest/core";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

describe("macro plugin ace-builds localization", () => {
    it("imports ace-builds locally instead of loading executable JS from cdn.jsdelivr.net", () => {
        const source = readFileSync(
            path.join(repoRoot, "plugins/macro/src/macro/macroEditor.ts"),
            "utf8",
        );
        expect(source).not.toContain("cdn.jsdelivr.net");
        expect(source).toContain('import ace from "ace-builds"');
        expect(source).toContain("useWorker: false");
    });

    it("bundles macro plugin without cdn.jsdelivr.net executable imports in dist outputs", () => {
        for (const rel of [
            "plugins/macro/dist/main.js",
            "dist/renderer/plugins/macro/dist/main.js",
            "dist-web/plugins/macro/dist/main.js",
        ]) {
            const fullPath = path.join(repoRoot, rel);
            if (!existsSync(fullPath)) continue;
            const content = readFileSync(fullPath, "utf8");
            expect(content, `${rel} must not reference cdn.jsdelivr.net/npm/ace-builds`).not.toContain(
                "cdn.jsdelivr.net/npm/ace-builds",
            );
        }
    });
});
