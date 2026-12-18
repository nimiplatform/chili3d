// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    getNimiShell,
    isNimiConnectionRequiredResult,
    NIMI_CONNECTION_REQUIRED_REASON_CODE,
    type NimiAppScope,
    type NimiRequireRuntimeBlockedResult,
    type NimiRequireRuntimeOptions,
    type NimiRequireRuntimeResult,
    type NimiShellElement,
    requireNimiRuntime,
    waitForNimiShell,
} from "@nimiplatform/app-shell";

export const CAD_ASSISTANT_SLOT_ID = "cad_assistant" as const;

export type CadRequireRuntimeFn = (
    options?: NimiRequireRuntimeOptions,
) => NimiRequireRuntimeResult | Promise<NimiRequireRuntimeResult>;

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
    return getCadNimiShell()?.scope ?? null;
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
 * Resolves the Nimi Runtime guard synchronously when `<nimi-shell>` is already upgraded
 * (or a synchronous test override is installed); returns a Promise otherwise.
 */
export function requireCadRuntimeOrSync(
    options: { feature?: string; silent?: boolean } = {},
): NimiRequireRuntimeResult | Promise<NimiRequireRuntimeResult> {
    const req = buildCadRequireOptions(options);
    if (requireRuntimeOverride) {
        return requireRuntimeOverride(req);
    }
    const shell = getCadNimiShell();
    if (shell && typeof shell.requireRuntime === "function") {
        return shell.requireRuntime(req);
    }
    return requireNimiRuntime(req);
}

export async function requireCadRuntime(
    options: { feature?: string; silent?: boolean } = {},
): Promise<NimiRequireRuntimeResult> {
    return await requireCadRuntimeOrSync(options);
}

export function openCadModelCenter(): void {
    const shell = getCadNimiShell();
    shell?.openCenter({
        section: "models",
        slotId: CAD_ASSISTANT_SLOT_ID,
    });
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

export { isNimiConnectionRequiredResult };

/**
 * Passively subscribes to `<nimi-shell>` disconnect/revocation events without ever
 * triggering login or opening Nimi Center on startup.
 */
export function subscribeCadRuntimeLifecycle(handlers: {
    onRevokedOrDisconnected: () => void;
}): () => void {
    let disposed = false;
    let attachedShell: NimiShellElement | null = null;

    const handleScopeChange = (ev: Event) => {
        const detail = (ev as CustomEvent<{ scope: NimiAppScope | null }>).detail;
        if (!detail?.scope) {
            handlers.onRevokedOrDisconnected();
        }
    };

    const handleRevoked = () => {
        handlers.onRevokedOrDisconnected();
    };

    const attach = (shell: NimiShellElement | null) => {
        if (disposed || !shell || attachedShell === shell) return;
        attachedShell = shell;
        shell.addEventListener("nimi:scope-change", handleScopeChange);
        shell.addEventListener("nimi:revoked", handleRevoked);
        shell.addEventListener("nimi:disconnected", handleRevoked);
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
            attachedShell.removeEventListener("nimi:scope-change", handleScopeChange);
            attachedShell.removeEventListener("nimi:revoked", handleRevoked);
            attachedShell.removeEventListener("nimi:disconnected", handleRevoked);
            attachedShell = null;
        }
    };
}
