// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { NimiAppScope } from "@nimiplatform/app-shell";
import type { LLMConfig } from "../settings";
import { NimiProvider } from "./nimi";
import type { LLMProvider } from "./types";

/** Creates the Nimi Runtime LLM provider bound to the declared `cad_assistant` slot. */
export function createProvider(config: LLMConfig, scope?: NimiAppScope): LLMProvider {
    return new NimiProvider({ slotId: config.slotId, scope });
}
