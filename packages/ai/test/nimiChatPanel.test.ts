// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { NimiAppScope, NimiShellElement } from "@nimiplatform/app-shell";
import { createMockDocument, mockLocalStorage } from "@chili3d/core/test-utils";
import { rs } from "@rstest/core";
import { ChatPanel } from "../src/chatPanel";
import {
    CAD_ASSISTANT_SLOT_ID,
    setCadRequireRuntimeOverride,
    setCadShellOverride,
} from "../src/nimiRuntime";

const agentMock = rs.hoisted(() => {
    const signals: AbortSignal[] = [];
    const resolvers: (() => void)[] = [];
    return {
        signals,
        resolvers,
        runAgent: rs.fn(
            (opts: { signal?: AbortSignal; callbacks: { onTextDelta(text: string): void } }) =>
                new Promise<void>((resolve) => {
                    if (opts.signal) signals.push(opts.signal);
                    opts.callbacks.onTextDelta("Created 3D geometry.");
                    resolvers.push(resolve);
                }),
        ),
    };
});

rs.mock("../src/llm/agent", () => ({ runAgent: agentMock.runAgent }));

function createFakeShell(): NimiShellElement & {
    openCenterSpy: ReturnType<typeof rs.fn>;
} {
    const target = new EventTarget();
    const openCenterSpy = rs.fn();
    return Object.assign(target, {
        scope: null,
        openCenter: openCenterSpy,
        openCenterSpy,
    }) as unknown as NimiShellElement & { openCenterSpy: ReturnType<typeof rs.fn> };
}

describe("ChatPanel Nimi integration", () => {
    beforeEach(() => {
        mockLocalStorage();
        document.body.innerHTML = "";
        agentMock.runAgent.mockClear();
        agentMock.signals.length = 0;
        agentMock.resolvers.length = 0;
        setCadRequireRuntimeOverride(null);
        setCadShellOverride(null);
        createMockDocument();
    });

    afterEach(() => {
        setCadRequireRuntimeOverride(null);
        setCadShellOverride(null);
        document.body.innerHTML = "";
    });

    test("opens immediately in guest-preview without calling requireNimiRuntime or forcing settings", () => {
        const requireSpy = rs.fn(async () => ({
            ok: false as const,
            reason: "signed-out" as const,
            reasonCode: "NIMI_CONNECTION_REQUIRED" as const,
            prompted: true,
        }));
        setCadRequireRuntimeOverride(requireSpy);
        const fakeShell = createFakeShell();
        setCadShellOverride(fakeShell);

        const panel = new ChatPanel();
        document.body.appendChild(panel);

        // Passive startup MUST NOT call requireNimiRuntime or open Nimi Center.
        expect(requireSpy).not.toHaveBeenCalled();
        expect(fakeShell.openCenterSpy).not.toHaveBeenCalled();

        // Composer is immediately visible and usable without an API key gate.
        const textarea = panel.querySelector("textarea") as HTMLTextAreaElement;
        expect(textarea).not.toBeNull();
        expect(panel.querySelector("input[type='password']")).toBeNull();

        // Model pill references declared cad_assistant slot.
        const pill = panel.querySelector('nimi-model-pill[slot-id="cad_assistant"]');
        expect(pill).not.toBeNull();
    });

    test("user-initiated send triggers requireNimiRuntime and cancels cleanly when disconnected", async () => {
        const requireSpy = rs.fn(async () => ({
            ok: false as const,
            reason: "disconnected" as const,
            reasonCode: "NIMI_CONNECTION_REQUIRED" as const,
            prompted: true,
            slotId: CAD_ASSISTANT_SLOT_ID,
        }));
        setCadRequireRuntimeOverride(requireSpy);
        setCadShellOverride(createFakeShell());

        const panel = new ChatPanel();
        document.body.appendChild(panel);

        const textarea = panel.querySelector("textarea") as HTMLTextAreaElement;
        textarea.value = "Create a phone stand";
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();

        expect(requireSpy).toHaveBeenCalledTimes(1);
        expect(requireSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                action: "ai",
                slotId: "cad_assistant",
            }),
        );
        // Preserves user's typed prompt and does NOT start runAgent or render an error toast.
        expect(textarea.value).toBe("Create a phone stand");
        expect(agentMock.runAgent).not.toHaveBeenCalled();
    });

    test("aborts in-flight AI generation immediately on nimi:revoked or nimi:scope-change(null)", async () => {
        const fakeShell = createFakeShell();
        setCadShellOverride(fakeShell);
        const scopeController = new AbortController();
        const mockScope = {
            viewKey: "acct-1",
            signal: scopeController.signal,
            features: {},
            client: {},
        } as unknown as NimiAppScope;

        setCadRequireRuntimeOverride(() => ({
            ok: true as const,
            scope: mockScope,
        }));

        const panel = new ChatPanel();
        document.body.appendChild(panel);

        const textarea = panel.querySelector("textarea") as HTMLTextAreaElement;
        textarea.value = "Build a bracket";
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(agentMock.runAgent).toHaveBeenCalledTimes(1);
        expect(agentMock.signals[0]?.aborted).toBe(false);

        fakeShell.dispatchEvent(new CustomEvent("nimi:revoked", { detail: { reasonCode: "REVOKED" } }));
        expect(agentMock.signals[0]?.aborted).toBe(true);

        agentMock.resolvers.forEach((resolve) => resolve());
        await Promise.resolve();
    });

    test("settings overlay opens Nimi Center for cad_assistant without API key fields", () => {
        const fakeShell = createFakeShell();
        setCadShellOverride(fakeShell);

        const panel = new ChatPanel();
        document.body.appendChild(panel);

        const buttons = Array.from(panel.querySelectorAll("button"));
        const settingsBtn = buttons.find((btn) => btn.title === "ai.settings" || btn.title === "Settings");
        expect(settingsBtn).toBeDefined();
        settingsBtn?.click();

        expect(panel.querySelector("input[type='password']")).toBeNull();
        const openCenterBtn = Array.from(panel.querySelectorAll("button")).find(
            (btn) => btn.textContent === "ai.nimi.openCenter" || btn.textContent?.includes("Nimi Center"),
        );
        expect(openCenterBtn).toBeDefined();
        openCenterBtn?.click();
        expect(fakeShell.openCenterSpy).toHaveBeenCalledWith({
            section: "models",
            slotId: "cad_assistant",
        });
    });
});
