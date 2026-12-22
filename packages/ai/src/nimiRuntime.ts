// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    getNimiShell,
    isNimiConnectionRequiredResult,
    isNimiSlotReady,
    NIMI_CONNECTION_REQUIRED_REASON_CODE,
    type NimiAppScope,
    type NimiAppSessionSnapshot,
    type NimiRequireRuntimeBlockedResult,
    type NimiRequireRuntimeOptions,
    type NimiRequireRuntimeResult,
    type NimiScopeChangeReason,
    type NimiShellElement,
    requireNimiRuntime,
    waitForNimiShell,
} from "@nimiplatform/app-shell";

export const CAD_ASSISTANT_SLOT_ID = "cad_assistant" as const;

export type CadRequireRuntimeFn = (
    options?: NimiRequireRuntimeOptions,
) => NimiRequireRuntimeResult | Promise<NimiRequireRuntimeResult>;

export interface CadScopeDisconnectInfo {
    readonly retained: boolean;
    readonly reason?: NimiScopeChangeReason;
}

let requireRuntimeOverride: CadRequireRuntimeFn | null = null;
let shellOverride: NimiShellElement | null | undefined;

export function setCadRequireRuntimeOverride(fn: CadRequireRuntimeFn | null): void {
    requireRuntimeOverride = fn;
}

export function setCadShellOverride(shell: NimiShellElement | null | undefined): void {
    shellOverride = shell;
}

export function getCadNimiShell(): NimiShellElement | null {
    if (shellOverride !== undefined) return shellOverride;
    if (typeof document === "undefined") return null;
    return getNimiShell();
}

export function getPassiveCadScope(): NimiAppScope | null {
    const shell = getCadNimiShell();
    const snapshot = shell?.snapshot;
    if (snapshot?.revoked) return null;
    return snapshot?.view?.scope ?? null;
}

export function isCadSlotReady(shell: NimiShellElement | null = getCadNimiShell()): boolean {
    if (!shell || typeof shell.getSlotState !== "function") return false;
    return isNimiSlotReady(shell.getSlotState(CAD_ASSISTANT_SLOT_ID));
}

function buildCadRequireOptions(options: {
    feature?: string;
    silent?: boolean;
}): NimiRequireRuntimeOptions {
    return {
        feature: options.feature ?? "AI CAD Copilot",
        action: "ai",
        slotId: CAD_ASSISTANT_SLOT_ID,
        ...(options.silent !== undefined ? { silent: options.silent } : {}),
    };
}

/**
 * Resolves the Nimi Runtime guard synchronously when `<nimi-shell>` is already ready
 * and the `cad_assistant` slot is ready (or a synchronous test override is installed);
 * otherwise delegates to `requireNimiRuntime` so `<nimi-shell>` refreshes slot state cleanly.
 */
export function requireCadRuntimeOrSync(
    options: { feature?: string; silent?: boolean } = {},
): NimiRequireRuntimeResult | Promise<NimiRequireRuntimeResult> {
    const req = buildCadRequireOptions(options);
    if (requireRuntimeOverride) {
        return requireRuntimeOverride(req);
    }
    const shell = getCadNimiShell();
    if (
        shell
        && shell.ready
        && typeof shell.requireRuntime === "function"
        && (!shell.scope?.features?.modelSettings || isCadSlotReady(shell))
    ) {
        return shell.requireRuntime(req);
    }
    return requireNimiRuntime(req);
}

export async function requireCadRuntime(
    options: { feature?: string; silent?: boolean } = {},
): Promise<NimiRequireRuntimeResult> {
    return await requireCadRuntimeOrSync(options);
}

export class NimiConnectionRequiredError extends Error {
    readonly code = NIMI_CONNECTION_REQUIRED_REASON_CODE;
    readonly result: NimiRequireRuntimeBlockedResult;

    constructor(result: NimiRequireRuntimeBlockedResult, message?: string) {
        super(message ?? `Nimi connection required (${result.reason})`);
        this.name = "NimiConnectionRequiredError";
        this.result = result;
    }
}

export function isNimiConnectionRequiredError(error: unknown): error is NimiConnectionRequiredError {
    if (error instanceof NimiConnectionRequiredError) return true;
    if (!error || typeof error !== "object") return false;
    return (error as { code?: unknown }).code === NIMI_CONNECTION_REQUIRED_REASON_CODE;
}

export { isNimiConnectionRequiredResult, isNimiSlotReady };

/**
 * Passively subscribes to `<nimi-shell>` disconnect/revocation events without ever
 * triggering login or opening Nimi Center on startup.
 */
export function subscribeCadRuntimeLifecycle(handlers: {
    onRevokedOrDisconnected: (info: CadScopeDisconnectInfo) => void;
}): () => void {
    let disposed = false;
    let attachedShell: NimiShellElement | null = null;
    let lastScope: NimiAppScope | null = null;
    let lastViewKey: string | null = null;
    let lastEmittedRevoked = false;

    const emitRevoked = () => {
        if (lastEmittedRevoked) return;
        lastEmittedRevoked = true;
        lastScope = null;
        lastViewKey = null;
        handlers.onRevokedOrDisconnected({ retained: false, reason: "revoked" });
    };

    const reconcileSnapshot = (snapshot: NimiAppSessionSnapshot) => {
        if (snapshot.revoked) {
            emitRevoked();
            return;
        }
        lastEmittedRevoked = false;
        const nextView = snapshot.view ?? null;
        const nextScope = nextView?.scope ?? null;
        const nextViewKey = nextView?.viewKey ?? null;

        if (nextScope === lastScope && nextViewKey === lastViewKey) {
            return;
        }

        if (lastViewKey !== null && nextViewKey !== null && lastViewKey !== nextViewKey) {
            lastScope = nextScope;
            lastViewKey = nextViewKey;
            handlers.onRevokedOrDisconnected({ retained: false, reason: "session-changed" });
            return;
        }

        if (nextScope !== null) {
            lastScope = nextScope;
            lastViewKey = nextViewKey;
            return;
        }

        const hadSession = lastScope !== null || lastViewKey !== null;
        lastScope = null;
        if (!hadSession) {
            // `view === null` without revocation on initial/guest state is never revocation.
            lastViewKey = nextViewKey;
            return;
        }

        if (snapshot.identity.status === "signed-out") {
            lastViewKey = null;
            handlers.onRevokedOrDisconnected({ retained: false, reason: "signed-out" });
        } else if (
            snapshot.runtime.status === "disconnected"
            && snapshot.runtime.reason === "manual-disconnect"
        ) {
            lastViewKey = null;
            handlers.onRevokedOrDisconnected({ retained: false, reason: "manual-disconnect" });
        } else if (nextViewKey !== null && nextViewKey === lastViewKey) {
            handlers.onRevokedOrDisconnected({ retained: true, reason: "transient-disconnect" });
        } else {
            lastViewKey = nextViewKey;
            handlers.onRevokedOrDisconnected({ retained: false, reason: "session-changed" });
        }
    };

    const handleSnapshotEvent = (ev: Event) => {
        const detail = (ev as CustomEvent<{ readonly snapshot?: NimiAppSessionSnapshot }>).detail;
        const snapshot = detail?.snapshot ?? attachedShell?.snapshot;
        if (snapshot) {
            reconcileSnapshot(snapshot);
        }
    };

    const handleScopeChange = (ev: Event) => {
        const detail = (
            ev as CustomEvent<{
                scope: NimiAppScope | null;
                viewKey?: string | null;
                retained?: boolean;
                reason?: NimiScopeChangeReason;
            }>
        ).detail;

        if (attachedShell?.snapshot?.revoked || detail?.reason === "revoked") {
            emitRevoked();
            return;
        }

        const snapshotView = attachedShell?.snapshot?.view ?? null;
        if (detail?.scope) {
            const resolvedViewKey =
                snapshotView && snapshotView.scope === detail.scope
                    ? snapshotView.viewKey
                    : typeof detail.viewKey === "string" && detail.viewKey.length > 0
                      ? detail.viewKey
                      : (snapshotView?.viewKey ?? null);
            const switched =
                lastViewKey !== null
                && resolvedViewKey !== null
                && lastViewKey !== resolvedViewKey;
            lastEmittedRevoked = false;
            lastScope = detail.scope;
            lastViewKey = resolvedViewKey;
            if (switched) {
                handlers.onRevokedOrDisconnected({ retained: false, reason: "session-changed" });
            }
            return;
        }

        const explicitClear =
            detail?.retained === false
            || (detail?.retained !== true
                && (detail?.reason === "signed-out"
                    || detail?.reason === "manual-disconnect"
                    || detail?.reason === "session-changed"));
        lastEmittedRevoked = false;
        lastScope = null;
        lastViewKey = explicitClear
            ? null
            : detail && "viewKey" in detail
              ? (detail.viewKey ?? null)
              : (snapshotView?.viewKey ?? lastViewKey);
        handlers.onRevokedOrDisconnected({
            retained: !explicitClear,
            reason: detail?.reason,
        });
    };

    const handleRevoked = () => {
        emitRevoked();
    };

    const handleDisconnected = (ev: Event) => {
        const detail = (ev as CustomEvent<{ manual?: boolean; retained?: boolean }>).detail;
        const explicitClear =
            detail?.retained === false
            || (detail?.retained !== true && detail?.manual === true);
        if (explicitClear) {
            lastViewKey = null;
        }
        lastScope = null;
        handlers.onRevokedOrDisconnected({
            retained: !explicitClear,
            reason: explicitClear ? "manual-disconnect" : "transient-disconnect",
        });
    };

    const attach = (shell: NimiShellElement | null) => {
        if (disposed || !shell || attachedShell === shell) return;
        attachedShell = shell;
        shell.addEventListener("nimi:ready", handleSnapshotEvent);
        shell.addEventListener("nimi:state-change", handleSnapshotEvent);
        shell.addEventListener("nimi:scope-change", handleScopeChange);
        shell.addEventListener("nimi:revoked", handleRevoked);
        shell.addEventListener("nimi:disconnected", handleDisconnected);

        const snapshot = shell.snapshot;
        if (snapshot?.revoked) {
            emitRevoked();
        } else if (snapshot) {
            lastScope = snapshot.view?.scope ?? null;
            lastViewKey = snapshot.view?.viewKey ?? null;
        }
    };

    const immediate = getCadNimiShell();
    if (immediate) {
        attach(immediate);
    } else if (typeof document !== "undefined" && document.querySelector("nimi-shell")) {
        void waitForNimiShell({ timeoutMs: 10_000 })
            .then((shell) => attach(shell))
            .catch(() => undefined);
    }

    return () => {
        disposed = true;
        if (attachedShell) {
            attachedShell.removeEventListener("nimi:ready", handleSnapshotEvent);
            attachedShell.removeEventListener("nimi:state-change", handleSnapshotEvent);
            attachedShell.removeEventListener("nimi:scope-change", handleScopeChange);
            attachedShell.removeEventListener("nimi:revoked", handleRevoked);
            attachedShell.removeEventListener("nimi:disconnected", handleDisconnected);
            attachedShell = null;
        }
    };
}
