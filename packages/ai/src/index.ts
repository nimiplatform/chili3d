// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

export { bridgePortFromUrl, connectBridge, DEFAULT_BRIDGE_PORT } from "./bridge";
export { ChatPanel } from "./chatPanel";
export { NimiProvider, toNimiTextTurnInput } from "./llm/nimi";
export {
    CAD_ASSISTANT_SLOT_ID,
    type CadScopeDisconnectInfo,
    getCadNimiShell,
    getPassiveCadScope,
    isCadSlotReady,
    isNimiConnectionRequiredError,
    isNimiConnectionRequiredResult,
    isNimiSlotReady,
    NimiConnectionRequiredError,
    requireCadRuntime,
    setCadRequireRuntimeOverride,
    setCadShellOverride,
    subscribeCadRuntimeLifecycle,
} from "./nimiRuntime";
export { type Skill, SkillStore } from "./skills";
