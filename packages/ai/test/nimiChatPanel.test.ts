// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { createMockDocument, mockLocalStorage } from "@chili3d/core/test-utils";
import type {
    NimiAppScope,
    NimiAppSessionSnapshot,
    NimiShellElement,
    NimiShellSlotState,
} from "@nimiplatform/app-shell";
import { rs } from "@rstest/core";
import { ChatPanel } from "../src/chatPanel";
import {
    CAD_ASSISTANT_SLOT_ID,
    isCadSlotReady,
    setCadRequireRuntimeOverride,
    setCadShellOverride,
    subscribeCadRuntimeLifecycle,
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

function createSnapshot(
    overrides?: Partial<NimiAppSessionSnapshot>,
): NimiAppSessionSnapshot {
    return Object.freeze({
        identity: { status: "checking" as const },
        runtime: { status: "disconnected" as const },
        busy: "none" as const,
        issue: null,
        pendingRevocation: false,
        revoked: false,
        view: null,
        webView: null,
        ...overrides,
    });
}

function createFakeShell(
    slotState: NimiShellSlotState | null = null,
    initialSnapshot: NimiAppSessionSnapshot = createSnapshot(),
): NimiShellElement & {
    openCenterSpy: ReturnType<typeof rs.fn>;
    setSnapshot: (next: NimiAppSessionSnapshot) => void;
} {
    let currentSnapshot = initialSnapshot;
    const target = new EventTarget();
    const openCenterSpy = rs.fn();
    Object.defineProperty(target, "snapshot", {
        get: () => currentSnapshot,
        configurable: true,
    });
    Object.defineProperty(target, "scope", {
        get: () => currentSnapshot.view?.scope ?? null,
        configurable: true,
    });
    return Object.assign(target, {
        ready: true,
        getSlotState: rs.fn(() => slotState),
        openCenter: openCenterSpy,
        openCenterSpy,
        setSnapshot(next: NimiAppSessionSnapshot) {
            currentSnapshot = next;
        },
    }) as unknown as NimiShellElement & {
        openCenterSpy: ReturnType<typeof rs.fn>;
        setSnapshot: (next: NimiAppSessionSnapshot) => void;
    };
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

    test("evaluates slot readiness via official isNimiSlotReady helper", () => {
        expect(
            isCadSlotReady(
                createFakeShell({
                    slotId: CAD_ASSISTANT_SLOT_ID,
                    posture: "local-configured",
                    ready: true,
                } as unknown as NimiShellSlotState),
            ),
        ).toBe(true);
        expect(
            isCadSlotReady(
                createFakeShell({
                    slotId: CAD_ASSISTANT_SLOT_ID,
                    posture: "cloud-configured",
                    ready: true,
                } as unknown as NimiShellSlotState),
            ),
        ).toBe(true);
        expect(
            isCadSlotReady(
                createFakeShell({
                    slotId: CAD_ASSISTANT_SLOT_ID,
                    posture: "cloud-configured",
                    ready: false,
                } as unknown as NimiShellSlotState),
            ),
        ).toBe(false);
        expect(
            isCadSlotReady(
                createFakeShell({
                    slotId: CAD_ASSISTANT_SLOT_ID,
                    posture: "unconfigured",
                    ready: false,
                } as unknown as NimiShellSlotState),
            ),
        ).toBe(false);
        expect(isCadSlotReady(createFakeShell(null))).toBe(false);
    });

    test("opens passively in guest-preview without calling requireNimiRuntime or openCenter", () => {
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

        // Model pill references declared cad_assistant slot inside the AI drawer.
        const pill = panel.querySelector('nimi-model-pill[slot-id="cad_assistant"]');
        expect(pill).not.toBeNull();
    });

    test("user-initiated send triggers requireNimiRuntime and returns quietly on connection-required", async () => {
        const requireSpy = rs.fn(async () => ({
            ok: false as const,
            reason: "disconnected" as const,
            reasonCode: "NIMI_CONNECTION_REQUIRED" as const,
            prompted: true,
            slotId: CAD_ASSISTANT_SLOT_ID,
        }));
        setCadRequireRuntimeOverride(requireSpy);
        const fakeShell = createFakeShell();
        setCadShellOverride(fakeShell);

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
        // Preserves user's typed prompt, does NOT start runAgent, and does NOT bypass with openCenter.
        expect(textarea.value).toBe("Create a phone stand");
        expect(agentMock.runAgent).not.toHaveBeenCalled();
        expect(fakeShell.openCenterSpy).not.toHaveBeenCalled();
    });

    test("aborts only the in-flight AI stream on transient nimi:scope-change without clearing user messages", async () => {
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

        fakeShell.dispatchEvent(
            new CustomEvent("nimi:scope-change", {
                detail: {
                    scope: null,
                    viewKey: "acct-1",
                    retained: true,
                    reason: "transient-disconnect",
                },
            }),
        );
        expect(agentMock.signals[0]?.aborted).toBe(true);

        agentMock.resolvers.forEach((resolve) => resolve());
        await Promise.resolve();

        // Transcript preserves the user's message; no workspace reset occurred.
        expect(panel.textContent).toContain("Build a bracket");
    });

    test("aborts in-flight AI generation immediately on nimi:revoked", async () => {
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

    test("settings overlay shows nimi-model-pill without API key fields or direct openCenter bypass buttons", () => {
        const fakeShell = createFakeShell();
        setCadShellOverride(fakeShell);

        const panel = new ChatPanel();
        document.body.appendChild(panel);

        const buttons = Array.from(panel.querySelectorAll("button"));
        const settingsBtn = buttons.find((btn) => btn.title === "ai.settings" || btn.title === "Settings");
        expect(settingsBtn).toBeDefined();
        settingsBtn?.click();

        expect(panel.querySelector("input[type='password']")).toBeNull();
        expect(
            panel.querySelectorAll('nimi-model-pill[slot-id="cad_assistant"]').length,
        ).toBeGreaterThanOrEqual(1);
        expect(
            Array.from(panel.querySelectorAll("button")).find((btn) =>
                btn.textContent?.includes("Nimi Center"),
            ),
        ).toBeUndefined();
        expect(fakeShell.openCenterSpy).not.toHaveBeenCalled();
    });

    test("handles 0.28.0 late-mount snapshot.revoked, ignores non-revoked view === null, and aborts on account viewKey switch", () => {
        // 1. view === null without revocation does NOT trigger revocation callback
        const checkingShell = createFakeShell(
            null,
            createSnapshot({
                identity: { status: "checking" },
                runtime: { status: "disconnected" },
                revoked: false,
                view: null,
            }),
        );
        setCadShellOverride(checkingShell);
        const onCheck = rs.fn();
        const unsubCheck = subscribeCadRuntimeLifecycle({ onRevokedOrDisconnected: onCheck });
        expect(onCheck).not.toHaveBeenCalled();
        unsubCheck();

        // 2. Late-mount when snapshot.revoked === true emits revoked immediately
        const revokedShell = createFakeShell(
            null,
            createSnapshot({
                identity: { status: "signed-out" },
                runtime: { status: "unavailable" },
                revoked: true,
                view: null,
            }),
        );
        setCadShellOverride(revokedShell);
        const onRevoked = rs.fn();
        const unsubRevoked = subscribeCadRuntimeLifecycle({ onRevokedOrDisconnected: onRevoked });
        expect(onRevoked).toHaveBeenCalledWith({ retained: false, reason: "revoked" });
        unsubRevoked();

        // 3. Same-view reconnect with new ephemeral scope.viewKey does NOT trigger disconnect,
        //    whereas genuine viewKey switch emits non-retained session-changed immediately.
        const conn1 = {
            viewKey: "connection-1",
            signal: new AbortController().signal,
            features: {},
            client: {},
        } as unknown as NimiAppScope;
        const conn2 = {
            viewKey: "connection-2",
            signal: new AbortController().signal,
            features: {},
            client: {},
        } as unknown as NimiAppScope;
        const connBob = {
            viewKey: "connection-3",
            signal: new AbortController().signal,
            features: {},
            client: {},
        } as unknown as NimiAppScope;
        const switchShell = createFakeShell(
            null,
            createSnapshot({
                identity: {
                    status: "signed-in",
                    user: { displayName: "Alice", accountId: "acct-a" },
                    viewKey: "identity-1",
                    signal: new AbortController().signal,
                },
                runtime: { status: "connected", scope: conn1 },
                view: { viewKey: "view-alice", scope: conn1 },
                webView: { viewKey: "view-alice", scope: conn1 },
            }),
        );
        setCadShellOverride(switchShell);
        const events: Array<{ retained: boolean; reason?: string }> = [];
        const unsubSwitch = subscribeCadRuntimeLifecycle({
            onRevokedOrDisconnected: (info) => events.push(info),
        });

        const sameViewSnap = createSnapshot({
            identity: {
                status: "signed-in",
                user: { displayName: "Alice", accountId: "acct-a" },
                viewKey: "identity-1",
                signal: new AbortController().signal,
            },
            runtime: { status: "connected", scope: conn2 },
            view: { viewKey: "view-alice", scope: conn2 },
            webView: { viewKey: "view-alice", scope: conn2 },
        });
        switchShell.setSnapshot(sameViewSnap);
        switchShell.dispatchEvent(
            new CustomEvent("nimi:scope-change", {
                detail: { scope: conn2, viewKey: "view-alice", retained: true, reason: "connected" },
            }),
        );
        expect(events).toEqual([]);

        const bobSnap = createSnapshot({
            identity: {
                status: "signed-in",
                user: { displayName: "Bob", accountId: "acct-b" },
                viewKey: "identity-2",
                signal: new AbortController().signal,
            },
            runtime: { status: "connected", scope: connBob },
            view: { viewKey: "view-bob", scope: connBob },
            webView: { viewKey: "view-bob", scope: connBob },
        });
        switchShell.setSnapshot(bobSnap);
        switchShell.dispatchEvent(
            new CustomEvent("nimi:scope-change", {
                detail: { scope: connBob, viewKey: "view-bob", retained: false, reason: "connected" },
            }),
        );
        expect(events).toEqual([{ retained: false, reason: "session-changed" }]);

        unsubSwitch();
    });
});
