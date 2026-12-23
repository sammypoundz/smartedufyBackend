"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OPENROUTER_MODEL = void 0;
exports.callOpenRouter = callOpenRouter;
const OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions";
exports.OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "google/gemini-3.5-flash";
async function callOpenRouter(messages, options = {}) {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
        throw Object.assign(new Error("AI service is not configured. Set OPENROUTER_API_KEY in the backend environment."), { status: 503 });
    }
    const response = await fetch(OPENROUTER_API_URL, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: options.model || exports.OPENROUTER_MODEL,
            messages,
            temperature: options.temperature ?? 0,
            max_tokens: options.maxTokens,
            ...(options.jsonMode === false
                ? {}
                : { response_format: { type: "json_object" } }),
            usage: { include: true },
        }),
    });
    if (!response.ok) {
        const detail = await response.text();
        console.error(`OpenRouter API error (${exports.OPENROUTER_MODEL}):`, response.status, detail.slice(0, 500));
        throw Object.assign(new Error(response.status === 404
            ? "The configured AI model was not found on OpenRouter. Set OPENROUTER_MODEL to an available vision-capable model."
            : response.status === 503
                ? "AI model is temporarily unavailable. Please retry in a moment."
                : `AI request failed (status ${response.status}).`), {
            status: [429, 500, 503].includes(response.status)
                ? response.status
                : 502,
        });
    }
    const data = (await response.json());
    const content = data.choices?.[0]?.message?.content;
    const text = typeof content === "string"
        ? content
        : Array.isArray(content)
            ? content.map((part) => part.text || "").join("")
            : "";
    return {
        text,
        id: data.id,
        model: data.model || options.model || exports.OPENROUTER_MODEL,
        finishReason: data.choices?.[0]?.finish_reason || undefined,
        usage: data.usage || {},
    };
}
