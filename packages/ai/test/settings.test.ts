// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { ObjectStorage } from "@chili3d/core";
import { mockLocalStorage } from "@chili3d/core/test-utils";
import { CAD_ASSISTANT_SLOT_ID } from "../src/nimiRuntime";
import { currentConfig, DEFAULT_CONTEXT_WINDOW, loadConfig, saveConfig } from "../src/settings";

describe("ai settings", () => {
    beforeEach(() => {
        mockLocalStorage();
    });

    test("stores non-credential preferences and always binds to Nimi cad_assistant slot", () => {
        saveConfig({ reasoningEffort: "low", contextWindow: 256_000 });

        const raw = localStorage.getItem("chili3d.app.ai.config");
        expect(raw).not.toBeNull();
        expect(JSON.parse(raw as string)).toEqual({
            reasoningEffort: "low",
            contextWindow: 256_000,
        });

        const loaded = loadConfig();
        expect(loaded).toEqual({
            provider: "nimi",
            slotId: CAD_ASSISTANT_SLOT_ID,
            reasoningEffort: "low",
            contextWindow: 256_000,
        });
    });

    test("omits thinking depth when unset so the Nimi slot default applies", () => {
        saveConfig({ reasoningEffort: "high" });
        expect(loadConfig()?.reasoningEffort).toBe("high");

        saveConfig({});
        expect(loadConfig()?.reasoningEffort).toBeUndefined();
    });

    test("scrubs legacy credentials and third-party provider fields on read", () => {
        ObjectStorage.default.setValue("ai.config", {
            provider: "legacy-provider",
            baseURL: "https://example.com/v1",
            apiKey: "old-secret-key",
            model: "legacy-model",
            contextWindow: 400_000,
        });

        const loaded = loadConfig();
        expect(loaded).toEqual({
            provider: "nimi",
            slotId: CAD_ASSISTANT_SLOT_ID,
            reasoningEffort: undefined,
            contextWindow: 400_000,
        });

        const raw = localStorage.getItem("chili3d.app.ai.config");
        expect(raw).not.toBeNull();
        expect(raw).not.toContain("old-secret-key");
        expect(raw).not.toContain("legacy-provider");
        expect(raw).not.toContain("https://example.com");
    });

    test("returns undefined from loadConfig when nothing is stored and defaults from currentConfig", () => {
        expect(loadConfig()).toBeUndefined();
        expect(currentConfig()).toEqual({
            provider: "nimi",
            slotId: CAD_ASSISTANT_SLOT_ID,
            contextWindow: DEFAULT_CONTEXT_WINDOW,
        });
    });
});
