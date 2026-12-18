// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { NimiAppScope } from "@nimiplatform/app-shell";
import type { NimiLocalAppTextTurnEvent, NimiLocalAppTextTurnInput } from "@nimiplatform/sdk/app";
import { rs } from "@rstest/core";
import { NimiProvider, toNimiTextTurnInput } from "../src/llm/nimi";
import type { StreamEvent } from "../src/llm/types";
import {
    CAD_ASSISTANT_SLOT_ID,
    isNimiConnectionRequiredError,
    setCadRequireRuntimeOverride,
} from "../src/nimiRuntime";

function createMockScope(options: {
    events?: NimiLocalAppTextTurnEvent[];
    onStreamTurn?: (input: NimiLocalAppTextTurnInput) => void;
    onCancel?: () => void;
    uploadStream?: (input: { body: Uint8Array; mimeType: string }) => Promise<{ artifactId: string }>;
    abortController?: AbortController;
} = {}): NimiAppScope {
    const controller = options.abortController ?? new AbortController();
    const events = options.events ?? [
        { type: "delta", sequence: "1", traceId: "t1", itemIndex: 0, text: "Done" },
        {
            type: "completed",
            sequence: "2",
            traceId: "t1",
            finishReason: "stop",
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        },
    ];
    return {
        viewKey: "view-account-a",
        signal: controller.signal,
        features: {} as NimiAppScope["features"],
        client: {
            ai: {
                text: {
                    streamTurn: rs.fn(async (input: NimiLocalAppTextTurnInput) => {
                        options.onStreamTurn?.(input);
                        let cancelled = false;
                        return {
                            cancel: rs.fn(async () => {
                                cancelled = true;
                                options.onCancel?.();
                            }),
                            async *[Symbol.asyncIterator]() {
                                for (const ev of events) {
                                    if (cancelled) return;
                                    yield ev;
                                }
                            },
                        };
                    }),
                },
                artifacts: {
                    uploadStream: rs.fn(
                        options.uploadStream
                            ?? (async ({ mimeType }: { body: Uint8Array; mimeType: string }) => ({
                                artifactId: "art-1",
                                sizeBytes: 4,
                                mimeType,
                            })),
                    ),
                },
            },
        } as unknown as NimiAppScope["client"],
    };
}

describe("NimiProvider", () => {
    afterEach(() => {
        setCadRequireRuntimeOverride(null);
    });

    test("streams text deltas, reasoning summaries, tool calls, usage, and finishReason", async () => {
        let capturedInput: NimiLocalAppTextTurnInput | undefined;
        const scope = createMockScope({
            onStreamTurn: (input) => {
                capturedInput = input;
            },
            events: [
                {
                    type: "reasoning-summary",
                    sequence: "1",
                    traceId: "t1",
                    itemIndex: 0,
                    text: "Planning a 80x70x15 phone stand",
                    itemCompleted: true,
                },
                {
                    type: "delta",
                    sequence: "2",
                    traceId: "t1",
                    itemIndex: 1,
                    text: "Building base...",
                },
                {
                    type: "tool-call",
                    sequence: "3",
                    traceId: "t1",
                    itemIndex: 2,
                    toolCall: {
                        id: "call_1",
                        name: "run_program",
                        arguments: { ops: [{ op: "box", dx: 80, dy: 70, dz: 15 }] },
                    },
                },
                {
                    type: "completed",
                    sequence: "4",
                    traceId: "t1",
                    finishReason: "tool-calls",
                    usage: {
                        promptTokens: 120,
                        completionTokens: 45,
                        cachedInputTokens: 30,
                        totalTokens: 165,
                    },
                },
            ],
        });

        const provider = new NimiProvider({ slotId: CAD_ASSISTANT_SLOT_ID, scope });
        const received: StreamEvent[] = [];
        for await (const ev of provider.streamChat({
            effort: "high",
            system: { stable: "CAD system", volatile: "Doc snapshot" },
            messages: [{ role: "user", content: "Create a phone stand" }],
            tools: [
                {
                    name: "run_program",
                    description: "Run modeling ops",
                    parameters: { type: "object", properties: { ops: { type: "array" } } },
                    handler: async () => "{}",
                },
            ],
        })) {
            received.push(ev);
        }

        expect(capturedInput?.selection?.slotId).toBe("cad_assistant");
        expect(capturedInput?.reasoning).toEqual({
            activation: "adaptive",
            presentation: "summary",
            effort: "high",
        });
        expect(capturedInput?.tools?.[0]?.name).toBe("run_program");

        expect(received).toEqual([
            { type: "thinking_delta", text: "Planning a 80x70x15 phone stand" },
            { type: "text", text: "Building base..." },
            {
                type: "tool_call",
                id: "call_1",
                name: "run_program",
                arguments: JSON.stringify({ ops: [{ op: "box", dx: 80, dy: 70, dz: 15 }] }),
            },
            {
                type: "usage",
                usage: {
                    inputTokens: 120,
                    outputTokens: 45,
                    cacheReadTokens: 30,
                    cacheCreationTokens: 0,
                },
            },
            { type: "done", stopReason: "tool_calls" },
        ]);
    });

    test("pairs assistant tool calls and tool results into ordered turnItems and uploads images", async () => {
        const scope = createMockScope();
        const input = await toNimiTextTurnInput(
            {
                system: { stable: "Sys", volatile: "" },
                messages: [
                    {
                        role: "user",
                        content: "Match this bracket",
                        images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
                    },
                    {
                        role: "assistant",
                        content: "Running box op",
                        toolCalls: [{ id: "tc_1", name: "run_program", arguments: '{"ops":[]}' }],
                    },
                    {
                        role: "tool",
                        toolCallId: "tc_1",
                        name: "run_program",
                        content: '{"created":[{"nodeId":"n1","name":"Box"}]}',
                        images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
                    },
                ],
                tools: [],
            },
            scope,
            CAD_ASSISTANT_SLOT_ID,
        );

        expect(input.messages[0]).toEqual({ role: "system", text: "Sys" });
        expect(input.messages[1]?.role).toBe("user");
        expect(input.messages[1]?.parts).toEqual([
            { type: "text", text: "Match this bracket" },
            { type: "artifact-ref", artifactId: "art-1", mediaType: "image/png", displayName: "image-1" },
        ]);
        expect(input.messages[2]).toEqual({
            role: "assistant",
            text: "",
            turnItems: [
                { type: "output", output: { type: "text", text: "Running box op" } },
                {
                    type: "output",
                    output: {
                        type: "tool-call",
                        toolCall: { id: "tc_1", name: "run_program", arguments: { ops: [] } },
                    },
                },
                {
                    type: "tool-result",
                    toolResult: {
                        toolCallId: "tc_1",
                        toolName: "run_program",
                        result: { created: [{ nodeId: "n1", name: "Box" }] },
                    },
                },
            ],
        });
        expect(input.messages[3]?.role).toBe("user");
        expect(input.messages[3]?.parts?.[1]).toMatchObject({ type: "artifact-ref", artifactId: "art-1" });
    });

    test("cancels the runtime stream when AbortSignal or scope signal aborts", async () => {
        const cancelSpy = rs.fn();
        const abortController = new AbortController();
        const scope = createMockScope({
            onCancel: cancelSpy,
            events: [
                { type: "delta", sequence: "1", traceId: "t1", itemIndex: 0, text: "First" },
                { type: "delta", sequence: "2", traceId: "t1", itemIndex: 0, text: "Second" },
                { type: "completed", sequence: "3", traceId: "t1", finishReason: "stop" },
            ],
        });

        const provider = new NimiProvider({ slotId: CAD_ASSISTANT_SLOT_ID, scope });
        const received: StreamEvent[] = [];
        for await (const ev of provider.streamChat({
            system: { stable: "Sys", volatile: "" },
            messages: [{ role: "user", content: "Make a cylinder" }],
            tools: [],
            signal: abortController.signal,
        })) {
            received.push(ev);
            abortController.abort();
        }

        expect(received).toEqual([{ type: "text", text: "First" }]);
        expect(cancelSpy).toHaveBeenCalledTimes(1);
    });

    test("surfaces failed stream events as errors and maps context length errors", async () => {
        const scope = createMockScope({
            events: [
                {
                    type: "failed",
                    sequence: "1",
                    traceId: "t1",
                    reasonCode: "CONTEXT_LENGTH_EXCEEDED",
                    actionHint: "Trim conversation history",
                },
            ],
        });

        const provider = new NimiProvider({ slotId: CAD_ASSISTANT_SLOT_ID, scope });
        let caught: (Error & { code?: string; status?: number }) | undefined;
        try {
            for await (const _ev of provider.streamChat({
                system: { stable: "Sys", volatile: "" },
                messages: [{ role: "user", content: "Long prompt" }],
                tools: [],
            })) {
                // no-op
            }
        } catch (error) {
            caught = error as Error & { code?: string; status?: number };
        }

        expect(caught).toBeDefined();
        expect(caught?.code).toBe("context_length_exceeded");
        expect(caught?.status).toBe(400);
        expect(caught?.message).toContain("Trim conversation history");
    });

    test("throws NimiConnectionRequiredError when requireCadRuntime blocks", async () => {
        setCadRequireRuntimeOverride(async () => ({
            ok: false,
            reason: "disconnected",
            reasonCode: "NIMI_CONNECTION_REQUIRED",
            prompted: true,
            slotId: "cad_assistant",
        }));

        const provider = new NimiProvider({ slotId: CAD_ASSISTANT_SLOT_ID });
        let caught: unknown;
        try {
            for await (const _ev of provider.streamChat({
                system: { stable: "Sys", volatile: "" },
                messages: [{ role: "user", content: "Hello" }],
                tools: [],
            })) {
                // no-op
            }
        } catch (error) {
            caught = error;
        }

        expect(isNimiConnectionRequiredError(caught)).toBe(true);
    });
});
