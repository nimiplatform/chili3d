// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { NimiAppScope } from "@nimiplatform/app-shell";
import type {
    NimiLocalAppFunctionTool,
    NimiLocalAppTextImageMime,
    NimiLocalAppTextMessage,
    NimiLocalAppTextPart,
    NimiLocalAppTextTurnEvent,
    NimiLocalAppTextTurnInput,
    NimiLocalAppTextTurnItem,
} from "@nimiplatform/sdk/app";
import type { NimiJsonObject, NimiJsonValue } from "@nimiplatform/sdk/contracts";
import {
    CAD_ASSISTANT_SLOT_ID,
    NimiConnectionRequiredError,
    requireCadRuntime,
} from "../nimiRuntime";
import type { ReasoningEffort } from "../settings";
import {
    type ChatMessage,
    flattenSystem,
    type ImagePart,
    type LLMProvider,
    type StreamChatOptions,
    type StreamEvent,
    type Tool,
} from "./types";

const MAX_NIMI_MESSAGES = 128;
const MAX_NIMI_TOOLS = 64;
const ALLOWED_IMAGE_MIMES = new Set<NimiLocalAppTextImageMime>([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
]);

export interface NimiProviderOptions {
    readonly slotId?: string;
    readonly scope?: NimiAppScope;
}

function decodeBase64ToBytes(base64: string): Uint8Array {
    const clean = base64.replace(/\s+/gu, "");
    const binary = globalThis.atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function normalizeImageMime(mediaType: string): NimiLocalAppTextImageMime | null {
    const lower = mediaType.trim().toLowerCase();
    if (lower === "image/jpg") return "image/jpeg";
    if (ALLOWED_IMAGE_MIMES.has(lower as NimiLocalAppTextImageMime)) {
        return lower as NimiLocalAppTextImageMime;
    }
    return null;
}

function normalizeJsonValue(value: unknown): NimiJsonValue {
    try {
        return JSON.parse(JSON.stringify(value ?? null)) as NimiJsonValue;
    } catch {
        return String(value ?? "");
    }
}

function normalizeJsonObject(value: unknown): NimiJsonObject {
    const normalized = normalizeJsonValue(value);
    if (normalized && typeof normalized === "object" && !Array.isArray(normalized)) {
        return normalized as NimiJsonObject;
    }
    return {};
}

function parseToolArgumentsObject(raw: string): NimiJsonObject {
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return normalizeJsonObject(parsed);
        }
        return { value: normalizeJsonValue(parsed) };
    } catch {
        return { raw };
    }
}

function parseToolResultPayload(raw: string): { result: NimiJsonValue; isError: boolean } {
    try {
        const parsed = JSON.parse(raw) as unknown;
        const normalized = normalizeJsonValue(parsed);
        const isError = Boolean(
            normalized
                && typeof normalized === "object"
                && !Array.isArray(normalized)
                && typeof (normalized as Record<string, unknown>)["error"] === "string"
                && !(normalized as Record<string, unknown>)["blocked"],
        );
        return { result: normalized, isError };
    } catch {
        return { result: raw, isError: false };
    }
}

function mapReasoningEffort(
    effort?: ReasoningEffort,
): NimiLocalAppTextTurnInput["reasoning"] | undefined {
    if (!effort) return undefined;
    const mapped = effort === "max" ? "maximum" : effort;
    return {
        activation: "adaptive",
        presentation: "summary",
        effort: mapped,
    };
}

function mapFinishReason(reason: "stop" | "length" | "tool-calls" | "content-filter"): string {
    switch (reason) {
        case "tool-calls":
            return "tool_calls";
        case "content-filter":
            return "content_filter";
        case "length":
            return "length";
        case "stop":
            return "stop";
    }
}

async function uploadImageParts(
    scope: NimiAppScope,
    images: readonly ImagePart[] | undefined,
    signal?: AbortSignal,
): Promise<NimiLocalAppTextPart[]> {
    if (!images || images.length === 0) return [];
    const artifacts = scope.client?.ai?.artifacts;
    if (!artifacts?.uploadStream) return [];

    const parts: NimiLocalAppTextPart[] = [];
    for (let i = 0; i < images.length; i++) {
        if (signal?.aborted) break;
        const img = images[i];
        const mimeType = normalizeImageMime(img.mediaType);
        if (!mimeType) continue;
        try {
            const bytes = decodeBase64ToBytes(img.data);
            const uploaded = await artifacts.uploadStream({
                body: bytes,
                mimeType,
                signal,
            });
            parts.push({
                type: "artifact-ref",
                artifactId: uploaded.artifactId,
                mediaType: mimeType,
                displayName: `image-${i + 1}`,
            });
        } catch {
            // Gracefully degrade to text-only if the runtime/model does not accept image uploads.
        }
    }
    return parts;
}

function convertTools(tools: readonly Tool[]): NimiLocalAppFunctionTool[] | undefined {
    if (tools.length === 0) return undefined;
    return tools.slice(0, MAX_NIMI_TOOLS).map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        inputSchema: normalizeJsonObject(tool.parameters),
    }));
}

export async function toNimiTextTurnInput(
    opts: StreamChatOptions,
    scope: NimiAppScope,
    slotId: string = CAD_ASSISTANT_SLOT_ID,
): Promise<NimiLocalAppTextTurnInput> {
    const messages: NimiLocalAppTextMessage[] = [];
    const systemText = flattenSystem(opts.system).trim();
    if (systemText) {
        messages.push({ role: "system", text: systemText });
    }

    const raw = opts.messages;
    let index = 0;
    while (index < raw.length) {
        const msg = raw[index];
        if (msg.role === "user") {
            const imageParts = await uploadImageParts(scope, msg.images, opts.signal);
            if (imageParts.length > 0) {
                const parts: NimiLocalAppTextPart[] = [];
                if (msg.content.trim()) {
                    parts.push({ type: "text", text: msg.content });
                } else {
                    parts.push({ type: "text", text: "Please inspect the attached image." });
                }
                parts.push(...imageParts);
                messages.push({ role: "user", text: "", parts });
            } else if (msg.content.trim()) {
                messages.push({ role: "user", text: msg.content });
            }
            index++;
            continue;
        }

        if (msg.role === "assistant") {
            const toolCalls = msg.toolCalls ?? [];
            if (toolCalls.length === 0) {
                if (msg.content.trim()) {
                    messages.push({ role: "assistant", text: msg.content });
                }
                index++;
                continue;
            }

            const turnItems: NimiLocalAppTextTurnItem[] = [];
            if (msg.content.trim()) {
                turnItems.push({
                    type: "output",
                    output: { type: "text", text: msg.content },
                });
            }

            const callNameById = new Map<string, string>();
            for (const tc of toolCalls) {
                if (callNameById.has(tc.id)) continue;
                callNameById.set(tc.id, tc.name);
                turnItems.push({
                    type: "output",
                    output: {
                        type: "tool-call",
                        toolCall: {
                            id: tc.id,
                            name: tc.name,
                            arguments: parseToolArgumentsObject(tc.arguments),
                        },
                    },
                });
            }

            const resolvedIds = new Set<string>();
            const toolScreenshotParts: NimiLocalAppTextPart[] = [];
            let nextIndex = index + 1;
            while (nextIndex < raw.length && raw[nextIndex].role === "tool") {
                const toolMsg = raw[nextIndex] as Extract<ChatMessage, { role: "tool" }>;
                const declaredName = callNameById.get(toolMsg.toolCallId);
                if (declaredName && !resolvedIds.has(toolMsg.toolCallId)) {
                    resolvedIds.add(toolMsg.toolCallId);
                    const { result, isError } = parseToolResultPayload(toolMsg.content);
                    turnItems.push({
                        type: "tool-result",
                        toolResult: {
                            toolCallId: toolMsg.toolCallId,
                            toolName: declaredName,
                            result,
                            ...(isError ? { isError: true } : {}),
                        },
                    });
                    if (toolMsg.images?.length) {
                        const uploaded = await uploadImageParts(scope, toolMsg.images, opts.signal);
                        toolScreenshotParts.push(...uploaded);
                    }
                }
                nextIndex++;
            }

            if (turnItems.length > 0) {
                messages.push({ role: "assistant", text: "", turnItems });
            }
            if (toolScreenshotParts.length > 0) {
                messages.push({
                    role: "user",
                    text: "",
                    parts: [
                        { type: "text", text: "Viewport capture returned by the previous CAD tool:" },
                        ...toolScreenshotParts,
                    ],
                });
            }
            index = nextIndex;
            continue;
        }

        // Orphan tool message (without a preceding assistant tool call): fold safely as user context.
        if (msg.content.trim()) {
            messages.push({
                role: "user",
                text: `[Tool ${msg.name} result]\n${msg.content}`,
            });
        }
        index++;
    }

    const boundedMessages =
        messages.length > MAX_NIMI_MESSAGES
            ? [
                  ...(messages[0]?.role === "system" ? [messages[0]] : []),
                  ...messages.slice(-(MAX_NIMI_MESSAGES - (messages[0]?.role === "system" ? 1 : 0))),
              ]
            : messages;

    const tools = convertTools(opts.tools);
    const reasoning = mapReasoningEffort(opts.effort);

    return {
        selection: { slotId },
        messages: boundedMessages,
        ...(tools ? { tools } : {}),
        ...(reasoning ? { reasoning } : {}),
    };
}

function buildFailureError(event: Extract<NimiLocalAppTextTurnEvent, { type: "failed" }>): Error {
    const message = event.actionHint
        ? `${event.reasonCode}: ${event.actionHint}`
        : `Nimi AI execution failed (${event.reasonCode})`;
    const err = new Error(message) as Error & { code?: string; status?: number };
    err.code = event.reasonCode;
    const upper = event.reasonCode.toUpperCase();
    if (upper.includes("CONTEXT") || upper.includes("LENGTH") || upper.includes("TOO_LONG")) {
        err.code = "context_length_exceeded";
        err.status = 400;
    }
    return err;
}

export class NimiProvider implements LLMProvider {
    readonly id = "nimi";
    private readonly slotId: string;
    private readonly fixedScope?: NimiAppScope;

    constructor(options: NimiProviderOptions = {}) {
        this.slotId = options.slotId ?? CAD_ASSISTANT_SLOT_ID;
        this.fixedScope = options.scope;
    }

    private async resolveScope(): Promise<NimiAppScope> {
        if (this.fixedScope) {
            if (this.fixedScope.signal.aborted) {
                throw new Error("Nimi session disconnected or revoked.");
            }
            return this.fixedScope;
        }
        const guard = await requireCadRuntime({ feature: "AI CAD Copilot" });
        if (!guard.ok) {
            throw new NimiConnectionRequiredError(guard);
        }
        return guard.scope;
    }

    async *streamChat(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
        if (opts.signal?.aborted) return;
        const scope = await this.resolveScope();
        if (opts.signal?.aborted || scope.signal.aborted) return;

        const input = await toNimiTextTurnInput(opts, scope, this.slotId);
        const stream = await scope.client.ai.text.streamTurn(input);

        let cancelled = false;
        const cancelStream = () => {
            if (cancelled) return;
            cancelled = true;
            void stream.cancel().catch(() => undefined);
        };

        opts.signal?.addEventListener("abort", cancelStream, { once: true });
        scope.signal.addEventListener("abort", cancelStream, { once: true });

        if (opts.signal?.aborted || scope.signal.aborted) {
            cancelStream();
            return;
        }

        try {
            let sawTerminal = false;
            for await (const event of stream) {
                if (cancelled || opts.signal?.aborted || scope.signal.aborted) {
                    cancelStream();
                    return;
                }
                if (event.type === "delta") {
                    if (event.text) yield { type: "text", text: event.text };
                } else if (event.type === "reasoning-summary") {
                    if (event.text) yield { type: "thinking_delta", text: event.text };
                } else if (event.type === "tool-call") {
                    yield {
                        type: "tool_call",
                        id: event.toolCall.id,
                        name: event.toolCall.name,
                        arguments: JSON.stringify(event.toolCall.arguments),
                    };
                } else if (event.type === "completed") {
                    sawTerminal = true;
                    if (event.usage) {
                        yield {
                            type: "usage",
                            usage: {
                                inputTokens: event.usage.promptTokens ?? 0,
                                outputTokens: event.usage.completionTokens ?? 0,
                                cacheReadTokens: event.usage.cachedInputTokens ?? 0,
                                cacheCreationTokens: 0,
                            },
                        };
                    }
                    yield { type: "done", stopReason: mapFinishReason(event.finishReason) };
                    break;
                } else if (event.type === "failed") {
                    sawTerminal = true;
                    throw buildFailureError(event);
                }
            }
            if (!sawTerminal && !cancelled && !opts.signal?.aborted && !scope.signal.aborted) {
                throw new Error("Nimi Runtime stream ended without a completion event.");
            }
        } finally {
            opts.signal?.removeEventListener("abort", cancelStream);
            scope.signal.removeEventListener("abort", cancelStream);
        }
    }
}
