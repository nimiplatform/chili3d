// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { ObjectStorage } from "@chili3d/core";
import { CAD_ASSISTANT_SLOT_ID } from "./nimiRuntime";

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface LLMConfig {
    provider: "nimi";
    slotId: typeof CAD_ASSISTANT_SLOT_ID;
    /** Omitted delegates reasoning depth to the active Nimi Center model slot configuration. */
    reasoningEffort?: ReasoningEffort;
    /** Context window estimate used by the local context meter and history compaction. */
    contextWindow?: number;
}

/** Default context window estimate used by the context meter until customized. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;

export const CONTEXT_WINDOW_OPTIONS = [200_000, 256_000, 400_000, 512_000, 1_000_000];

const STORAGE_KEY = "ai.config";

interface StoredPreferences {
    reasoningEffort?: ReasoningEffort;
    contextWindow?: number;
}

export function loadConfig(): LLMConfig | undefined {
    const saved = ObjectStorage.default.value<Record<string, unknown>>(STORAGE_KEY);
    if (!saved) return undefined;

    // Strip any legacy credential or provider fields persisted prior to Nimi adaptation.
    const reasoningEffort =
        typeof saved["reasoningEffort"] === "string"
        && (REASONING_EFFORTS as readonly string[]).includes(saved["reasoningEffort"])
            ? (saved["reasoningEffort"] as ReasoningEffort)
            : undefined;
    const contextWindow =
        typeof saved["contextWindow"] === "number" && Number.isFinite(saved["contextWindow"]) && saved["contextWindow"] > 0
            ? saved["contextWindow"]
            : DEFAULT_CONTEXT_WINDOW;

    if ("apiKey" in saved || "baseURL" in saved || "provider" in saved || "model" in saved) {
        persist({ reasoningEffort, contextWindow });
    }

    return {
        provider: "nimi",
        slotId: CAD_ASSISTANT_SLOT_ID,
        reasoningEffort,
        contextWindow,
    };
}

export function saveConfig(config: Partial<Pick<LLMConfig, "reasoningEffort" | "contextWindow">>): void {
    persist({
        reasoningEffort: config.reasoningEffort,
        contextWindow: config.contextWindow,
    });
}

function persist(prefs: StoredPreferences): void {
    const clean: StoredPreferences = {};
    if (prefs.reasoningEffort !== undefined) clean.reasoningEffort = prefs.reasoningEffort;
    if (prefs.contextWindow !== undefined) clean.contextWindow = prefs.contextWindow;
    ObjectStorage.default.setValue(STORAGE_KEY, clean);
}

/** Current AI assistant preferences; always ready for Nimi Runtime without API keys. */
export function currentConfig(): LLMConfig {
    return (
        loadConfig() ?? {
            provider: "nimi",
            slotId: CAD_ASSISTANT_SLOT_ID,
            contextWindow: DEFAULT_CONTEXT_WINDOW,
        }
    );
}
