// Shared model API transport for chat, memory, templates and standalone pages.
// Supports OpenAI-compatible endpoints (including Google /v1beta/openai) and Google Gemini native REST API.
(function () {
    const { extractApiErrorMessage, formatApiErrorMessage, getApiUsagePayload } = window.RPHubUtils;
    const { extractNativeReasoning, isNativeReasoningPart } = window.RPHubCardUtils;

    const ALLOWED_API_FORMATS = new Set(['auto', 'openai', 'gemini']);
    const GEMINI_SAFETY_CATEGORIES = [
        'HARM_CATEGORY_HARASSMENT',
        'HARM_CATEGORY_HATE_SPEECH',
        'HARM_CATEGORY_SEXUALLY_EXPLICIT',
        'HARM_CATEGORY_DANGEROUS_CONTENT'
    ];
    const GEMINI_MAX_MODEL_PAGES = 5;

    const normalizeApiFormat = (value) => {
        const v = String(value || '').trim().toLowerCase();
        return ALLOWED_API_FORMATS.has(v) ? v : 'auto';
    };

    const stripKnownApiTail = (rawUrl) => {
        let root = String(rawUrl || '').trim().replace(/\/+$/, '');
        if (!root) return '';
        root = root.replace(/\/(?:chat\/completions|models|embeddings)$/i, '').replace(/\/+$/, '');
        return root;
    };

    const resolveApiProtocol = (baseUrl, explicitFormat = 'auto') => {
        const fmt = normalizeApiFormat(explicitFormat);
        if (fmt === 'openai' || fmt === 'gemini') return fmt;
        const cleaned = stripKnownApiTail(baseUrl);
        if (!cleaned) return 'openai';
        let hostname = '';
        let pathname = '';
        try {
            const parsed = new URL(cleaned);
            hostname = parsed.hostname.toLowerCase();
            pathname = parsed.pathname.replace(/\/+$/, '');
        } catch (_) {
            pathname = cleaned.replace(/^[a-z]+:\/\/[^/]*/i, '').replace(/\/+$/, '');
        }
        if (/\/openai(?:\/|$)/i.test(pathname)) return 'openai';
        if (hostname === 'generativelanguage.googleapis.com') return 'gemini';
        if (/\/v1(?:beta|alpha)$/i.test(pathname)) return 'gemini';
        return 'openai';
    };

    const isGoogleOpenAiCompatEndpoint = (url, protocol = 'openai') => {
        if (protocol !== 'openai') return false;
        const text = String(url || '').trim();
        if (!text) return false;
        try {
            const parsed = new URL(text);
            const host = parsed.hostname.toLowerCase();
            const pathname = parsed.pathname.toLowerCase();
            return host === 'generativelanguage.googleapis.com' || /\/v1beta\/openai(?:\/|$)/i.test(pathname);
        } catch (_) {
            return /generativelanguage\.googleapis\.com/i.test(text) || /\/v1beta\/openai(?:\/|$)/i.test(text);
        }
    };

    const buildOpenAiApiRoot = (baseUrl) => {
        const root = stripKnownApiTail(baseUrl);
        if (!root) return '';
        if (/\/(?:v\d+(?:beta|alpha)?|openai)(?:\/openai)?$/i.test(root)) {
            return root;
        }
        return `${root}/v1`;
    };

    const buildGeminiApiRoot = (baseUrl) => {
        const root = stripKnownApiTail(baseUrl);
        if (!root) return '';
        if (/\/v\d+(?:beta|alpha)?$/i.test(root)) {
            return root;
        }
        return `${root}/v1beta`;
    };

    const buildApiEndpoint = (baseUrl, path) => {
        const apiRoot = buildOpenAiApiRoot(baseUrl);
        if (!apiRoot) return '';
        const cleanPath = String(path || '').replace(/^\/+/, '');
        return cleanPath ? `${apiRoot}/${cleanPath}` : apiRoot;
    };

    const normalizeProtocolBaseUrl = (baseUrl, explicitFormat = 'auto') => {
        const protocol = resolveApiProtocol(baseUrl, explicitFormat);
        return protocol === 'gemini' ? buildGeminiApiRoot(baseUrl) : buildOpenAiApiRoot(baseUrl);
    };

    const cleanGeminiModelId = (model) => String(model || '').trim().replace(/^models\//i, '');

    const GEMINI_SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

    const buildUserInputToolMessages = (text, callId) => [
        {
            role: 'assistant',
            content: null,
            tool_calls: [{
                id: callId,
                type: 'function',
                function: { name: 'read_user_input', arguments: '{}' },
                extra_content: { google: { thought_signature: GEMINI_SKIP_THOUGHT_SIGNATURE } }
            }]
        },
        {
            role: 'tool',
            tool_call_id: callId,
            content: JSON.stringify({ source: 'user_input', text })
        }
    ];

    const parsePayload = (text, status) => {
        const data = JSON.parse(text);
        const error = extractApiErrorMessage(data, status);
        if (error) throw new Error(error);
        return data;
    };

    const readTextContent = value => Array.isArray(value)
        ? value.filter(part => !isNativeReasoningPart(part)).map(part => part?.text || part?.content || '').join('')
        : String(value || '');

    // 仅用于日志：合并响应字段，不提取正文或解码工具参数。
    const mergeResponseDelta = (previous = {}, delta = {}, append = true) => {
        const merged = { ...previous };
        for (const [key, value] of Object.entries(delta)) {
            if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
            if (Array.isArray(value)) {
                const items = Array.isArray(merged[key]) ? [...merged[key]] : [];
                if (!append) {
                    merged[key] = value.length ? value : items;
                    continue;
                }
                value.forEach((part, position) => {
                    const index = part?.index ?? (key === 'tool_calls' ? position : null);
                    if (Number.isInteger(index) && index >= 0) items[index] = mergeResponseDelta(items[index], part);
                    else items.push(part);
                });
                merged[key] = items;
            } else if (value && typeof value === 'object') {
                merged[key] = mergeResponseDelta(merged[key], value, append);
            } else if (typeof value === 'string' && /^(content|text|reasoning_content|reasoning|thinking|thinking_content|thought|thoughts|reasoning_text|refusal|arguments|name)$/.test(key)) {
                if (value || merged[key] === undefined) {
                    merged[key] = (append && typeof merged[key] === 'string' ? merged[key] : '') + value;
                }
            } else if (value !== null || merged[key] === undefined) {
                merged[key] = value;
            }
        }
        return merged;
    };

    const replyTool = {
        type: 'function',
        function: {
            name: 'output_reply',
            description: '将本次回复交给聊天界面显示。遵守现有输出规则，正文及需要附带的面板、图片标记、变量更新块等全部放入 content，不在普通消息中重复输出。检索工具返回结果后，只传新增回复内容。',
            parameters: {
                type: 'object',
                properties: { content: { type: 'string', description: '本次回复的原文，保留原有格式；作为 JSON 字符串正确转义。' } },
                required: ['content'],
                additionalProperties: false
            }
        }
    };

    const buildAuthHeaders = (apiKey, protocol, hasBody) => {
        const headers = {};
        if (hasBody) headers['Content-Type'] = 'application/json';
        if (protocol === 'gemini') {
            headers['x-goog-api-key'] = apiKey;
        } else {
            headers.Authorization = `Bearer ${apiKey}`;
            if (!hasBody) headers['Content-Type'] = 'application/json';
        }
        return headers;
    };

    // 超时按“多久没有响应”计算，持续输出的长回复不会因总时长被中断。
    const withApiResponse = async (options, read) => {
        const controller = new AbortController();
        const abort = () => controller.abort();
        let timer;
        let timedOut = false;
        const touch = () => {
            clearTimeout(timer);
            timer = setTimeout(() => { timedOut = true; controller.abort(); }, 300000);
        };
        if (options.signal?.aborted) abort();
        else options.signal?.addEventListener('abort', abort, { once: true });
        touch();
        const protocol = options.protocol === 'gemini' ? 'gemini' : 'openai';
        const hasBody = options.body !== undefined;
        try {
            const response = await fetch(options.url, {
                method: hasBody ? 'POST' : 'GET',
                headers: buildAuthHeaders(options.apiKey, protocol, hasBody),
                ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
                signal: controller.signal
            });
            touch();
            if (!response.ok) {
                const text = await response.text();
                options.onErrorResponse?.(text);
                let payload;
                try { payload = JSON.parse(text); } catch (_) { }
                const apiError = new Error(extractApiErrorMessage(payload, response.status) || formatApiErrorMessage(response.status, text));
                apiError.status = response.status;
                const errObj = payload && typeof payload === 'object'
                    ? (payload.error && typeof payload.error === 'object' ? payload.error : payload)
                    : null;
                if (errObj) {
                    if (errObj.code !== undefined && errObj.code !== null && String(errObj.code).trim()) {
                        apiError.errorCode = String(errObj.code).trim();
                    }
                    if (errObj.status !== undefined && errObj.status !== null && String(errObj.status).trim() && !apiError.errorCode) {
                        apiError.errorCode = String(errObj.status).trim();
                    }
                    if (errObj.param !== undefined && errObj.param !== null && String(errObj.param).trim()) {
                        apiError.errorParam = String(errObj.param).trim();
                    }
                }
                throw apiError;
            }
            return await read(response, touch);
        } catch (error) {
            if (timedOut && !options.signal?.aborted) {
                const timeout = new Error('API 响应超时，请稍后重试');
                timeout.name = 'TimeoutError';
                throw timeout;
            }
            throw error;
        } finally {
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', abort);
        }
    };

    const requestJson = options => withApiResponse(options, async response => parsePayload(await response.text(), response.status));

    // --- Gemini Schema & Message Conversion Helpers ---
    const GEMINI_STRIPPED_SCHEMA_KEYS = new Set(['additionalProperties', '$schema', '$id', '$defs', 'definitions']);

    const cleanGeminiSchema = (schema) => {
        if (Array.isArray(schema)) return schema.map(cleanGeminiSchema);
        if (!schema || typeof schema !== 'object') return schema;
        const out = {};
        for (const [key, value] of Object.entries(schema)) {
            if (GEMINI_STRIPPED_SCHEMA_KEYS.has(key)) continue;
            if (value === undefined) continue;
            out[key] = cleanGeminiSchema(value);
        }
        return out;
    };

    const parseStrictJsonObject = (rawArgs, callName = '') => {
        if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
        if (typeof rawArgs !== 'string') {
            throw new Error(`工具调用「${callName || 'unknown'}」参数必须是合法 JSON 对象字符串`);
        }
        let parsed;
        try {
            parsed = JSON.parse(rawArgs);
        } catch (_) {
            throw new Error(`工具调用「${callName || 'unknown'}」参数 JSON 解析失败，已中止回传`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`工具调用「${callName || 'unknown'}」参数必须为 JSON 对象，已中止回传`);
        }
        return parsed;
    };

    const parseDataUrlToInlineData = (url) => {
        const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(String(url || '').trim());
        if (!match) return null;
        return { mimeType: match[1].trim(), data: match[2].trim() };
    };

    const convertUserContentToGeminiParts = (content) => {
        if (typeof content === 'string') {
            return content ? [{ text: content }] : [];
        }
        if (!Array.isArray(content)) return [];
        const parts = [];
        for (const part of content) {
            if (!part) continue;
            if (typeof part === 'string') {
                if (part) parts.push({ text: part });
                continue;
            }
            if (part.type === 'text' && typeof part.text === 'string') {
                if (part.text) parts.push({ text: part.text });
            } else if (part.type === 'image_url') {
                const rawUrl = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
                const inlineData = parseDataUrlToInlineData(rawUrl);
                if (inlineData) parts.push({ inlineData });
            }
        }
        return parts;
    };

    const buildGeminiThinkingConfig = (model, reasoningEffort) => {
        const effort = String(reasoningEffort || '').trim().toLowerCase();
        if (!effort) return null;
        const cleanModel = cleanGeminiModelId(model).toLowerCase();
        if (/gemini-2\.5/.test(cleanModel)) {
            if (effort === 'none') return { thinkingBudget: 0 };
            if (effort === 'low' || effort === 'minimal') return { thinkingBudget: 1024, includeThoughts: true };
            if (effort === 'medium') return { thinkingBudget: 8192, includeThoughts: true };
            if (effort === 'high' || effort === 'max') return { thinkingBudget: 24576, includeThoughts: true };
            return null;
        }
        // Gemini 3+ and general thinking models use thinkingLevel
        if (effort === 'none' || effort === 'minimal') return { thinkingLevel: 'MINIMAL', includeThoughts: false };
        if (effort === 'low') return { thinkingLevel: 'LOW', includeThoughts: true };
        if (effort === 'medium') return { thinkingLevel: 'MEDIUM', includeThoughts: true };
        if (effort === 'high' || effort === 'max') return { thinkingLevel: 'HIGH', includeThoughts: true };
        return null;
    };

    const convertOpenAiMessagesToGemini = (messages = []) => {
        const systemParts = [];
        const contents = [];
        const callIdToName = new Map();

        const pushContentEntry = (role, parts, { allowMerge = true } = {}) => {
            if (!parts.length) return;
            const prev = contents[contents.length - 1];
            if (allowMerge && prev && prev.role === role) {
                prev.parts.push(...parts);
            } else {
                contents.push({ role, parts: [...parts] });
            }
        };

        for (const msg of messages) {
            if (!msg || typeof msg !== 'object') continue;
            if (msg.role === 'system') {
                const text = readTextContent(msg.content);
                if (text) systemParts.push({ text });
                continue;
            }
            if (msg.role === 'user') {
                const parts = convertUserContentToGeminiParts(msg.content);
                pushContentEntry('user', parts.length ? parts : [{ text: ' ' }], { allowMerge: true });
                continue;
            }
            if (msg.role === 'assistant') {
                const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
                toolCalls.forEach(call => {
                    if (call?.id && call?.function?.name) callIdToName.set(call.id, call.function.name);
                });
                const callsById = new Map(toolCalls.filter(c => c?.id).map(c => [c.id, c]));
                const emittedCallIds = new Set();
                const modelParts = [];
                let hasSignature = false;

                const savedParts = Array.isArray(msg.extra_content?.gemini_parts) ? msg.extra_content.gemini_parts : null;
                if (savedParts && savedParts.length > 0) {
                    for (const saved of savedParts) {
                        if (!saved || typeof saved !== 'object') continue;
                        if (saved.kind === 'thought') {
                            const part = { thought: true, text: String(saved.text || '') };
                            if (saved.thoughtSignature) { part.thoughtSignature = saved.thoughtSignature; hasSignature = true; }
                            modelParts.push(part);
                        } else if (saved.kind === 'text') {
                            const part = { text: String(saved.text || '') };
                            if (saved.thoughtSignature) { part.thoughtSignature = saved.thoughtSignature; hasSignature = true; }
                            modelParts.push(part);
                        } else if (saved.kind === 'functionCall') {
                            const matchedCall = (saved.callId && callsById.get(saved.callId))
                                || toolCalls.find(c => c?.function?.name === saved.name && !emittedCallIds.has(c.id));
                            if (!matchedCall) continue;
                            if (matchedCall.id) emittedCallIds.add(matchedCall.id);
                            const args = parseStrictJsonObject(matchedCall.function?.arguments, matchedCall.function?.name);
                            const sig = matchedCall.extra_content?.google?.thought_signature || saved.thoughtSignature || '';
                            const part = { functionCall: { name: matchedCall.function.name, args } };
                            if (sig) { part.thoughtSignature = sig; hasSignature = true; }
                            modelParts.push(part);
                        }
                    }
                    // Append any tool_calls that were not present in savedParts
                    for (const call of toolCalls) {
                        if (call.id && emittedCallIds.has(call.id)) continue;
                        const args = parseStrictJsonObject(call.function?.arguments, call.function?.name);
                        const sig = call.extra_content?.google?.thought_signature || '';
                        const part = { functionCall: { name: call.function.name, args } };
                        if (sig) { part.thoughtSignature = sig; hasSignature = true; }
                        modelParts.push(part);
                    }
                } else {
                    const text = readTextContent(msg.content);
                    if (text) modelParts.push({ text });
                    for (const call of toolCalls) {
                        const args = parseStrictJsonObject(call.function?.arguments, call.function?.name);
                        const sig = call.extra_content?.google?.thought_signature || '';
                        const part = { functionCall: { name: call.function.name, args } };
                        if (sig) { part.thoughtSignature = sig; hasSignature = true; }
                        modelParts.push(part);
                    }
                }

                // Never merge model turns carrying thoughtSignature to preserve per-part signature fidelity
                const prevHasSig = contents.length > 0 && contents[contents.length - 1].role === 'model'
                    && contents[contents.length - 1].parts.some(p => Boolean(p.thoughtSignature));
                pushContentEntry('model', modelParts, { allowMerge: !hasSignature && !prevHasSig });
                continue;
            }
            if (msg.role === 'tool') {
                const fnName = String(msg.name || (msg.tool_call_id ? callIdToName.get(msg.tool_call_id) : '') || '').trim();
                if (!fnName) {
                    throw new Error(`回传工具结果失败：找不到 tool_call_id (${msg.tool_call_id || ''}) 对应的函数名`);
                }
                let responseVal = msg.content;
                if (typeof responseVal === 'string') {
                    try {
                        const parsed = JSON.parse(responseVal);
                        responseVal = parsed;
                    } catch (_) { /* Keep string */ }
                }
                const responseObj = { result: responseVal };
                pushContentEntry('user', [{ functionResponse: { name: fnName, response: responseObj } }], { allowMerge: true });
            }
        }

        return { systemParts, contents };
    };

    const mapGeminiFinishReason = (reason) => {
        const upper = String(reason || '').trim().toUpperCase();
        if (!upper) return null;
        if (upper === 'STOP') return 'stop';
        if (upper === 'MAX_TOKENS') return 'length';
        if (['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY'].includes(upper)) {
            return 'content_filter';
        }
        return upper.toLowerCase();
    };

    const mapGeminiUsage = (meta) => {
        if (!meta || typeof meta !== 'object') return null;
        const promptTokens = Number(meta.promptTokenCount) || 0;
        const candidatesTokens = Number(meta.candidatesTokenCount) || 0;
        const thoughtsTokens = Number(meta.thoughtsTokenCount) || 0;
        const completionTokens = candidatesTokens + thoughtsTokens;
        const totalTokens = Number(meta.totalTokenCount) || (promptTokens + completionTokens);
        const cachedTokens = Number(meta.cachedContentTokenCount) || 0;
        return {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: totalTokens,
            ...(thoughtsTokens > 0 ? { completion_tokens_details: { reasoning_tokens: thoughtsTokens } } : {}),
            ...(cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {})
        };
    };

    const shouldRetryGeminiWithoutThinkingConfig = (error, sentThinkingConfig, emittedAnyOutput, signal) => {
        if (!sentThinkingConfig) return false;
        if (emittedAnyOutput || signal?.aborted) return false;
        if (error?.status !== 400) return false;
        const code = String(error?.errorCode || '').trim().toLowerCase();
        const codeTokens = new Set(code.split(/[^a-z0-9]+/).filter(Boolean));
        const msg = String(error?.message || '');
        const msgLower = msg.toLowerCase();
        if (codeTokens.has('missing') || codeTokens.has('required') || codeTokens.has('insufficient') || codeTokens.has('quota')) {
            return false;
        }
        if (/(?:missing\s+(?:required\s+)?(?:parameter|field|value)|is\s+required|must\s+be\s+provided|insufficient\s+(?:credits|quota|balance))/i.test(msgLower)) {
            return false;
        }
        const mentionsThinking = /\b(?:thinkingConfig|thinking_config|thinkingBudget|thinking_budget|thinkingLevel|thinking_level|includeThoughts|include_thoughts)\b/i.test(msg);
        if (!mentionsThinking) return false;
        return /(?:unsupported|unknown|unrecognized|not\s+supported|not\s+allowed|invalid|cannot\s+find\s+field|unexpected|not\s+enabled|budget\s+is\s+not|level\s+is\s+not|不支持)/i.test(msgLower);
    };

    // --- Models List (OpenAI & Gemini with pagination + slot filtering) ---
    const requestModels = async ({ baseUrl, apiKey, apiFormat = 'auto', slot = 'chat', signal } = {}) => {
        const protocol = resolveApiProtocol(baseUrl, apiFormat);
        if (protocol !== 'gemini') {
            const url = buildApiEndpoint(baseUrl, 'models');
            return requestJson({ url, apiKey, signal, protocol: 'openai' });
        }
        const root = buildGeminiApiRoot(baseUrl);
        const byId = new Map();
        const seenTokens = new Set();
        let pageToken = '';

        for (let pageIndex = 0; pageIndex < GEMINI_MAX_MODEL_PAGES; pageIndex++) {
            const url = `${root}/models?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
            const page = await requestJson({ url, apiKey, signal, protocol: 'gemini' });
            const models = Array.isArray(page?.models) ? page.models : [];
            for (const item of models) {
                if (!item || typeof item !== 'object') continue;
                const id = cleanGeminiModelId(item.name || item.id);
                if (!id || byId.has(id)) continue;
                const methods = Array.isArray(item.supportedGenerationMethods) ? item.supportedGenerationMethods : null;
                byId.set(id, {
                    id,
                    display_name: String(item.displayName || id),
                    ...(methods ? { supportedGenerationMethods: methods } : {})
                });
            }
            const nextToken = typeof page?.nextPageToken === 'string' ? page.nextPageToken.trim() : '';
            if (!nextToken || seenTokens.has(nextToken)) break;
            seenTokens.add(nextToken);
            pageToken = nextToken;
        }

        const allModels = [...byId.values()];
        const filtered = allModels.filter(model => {
            const methods = model.supportedGenerationMethods;
            if (!Array.isArray(methods) || methods.length === 0) return true;
            if (slot === 'embedding' || slot === 'memoryEmbeddingModel') {
                return methods.includes('embedContent') || methods.includes('batchEmbedContents');
            }
            return methods.includes('generateContent');
        });
        return { data: filtered };
    };

    // --- Embeddings (OpenAI & Gemini :embedContent / :batchEmbedContents with strict fallback) ---
    const isGeminiBatchUnsupportedError = (error) => {
        const status = error?.status;
        if (status === 405 || status === 501) return true;
        if (status === 404 || status === 400) {
            const msg = String(error?.message || '').toLowerCase();
            return /(?:^|[\s:'"`(/])(?:(?:unknown|unrecognized|unsupported|unimplemented)\s+(?:method|action|endpoint|route|operation|rpc)\s+['"`]?batchembedcontents['"`]?|(?:method\s+)?['"`]?batchembedcontents['"`]?\s+(?:method\s+)?(?:is\s+)?(?:not\s+(?:found|supported|allowed|implemented)|unsupported|unimplemented))(?=$|[\s.,;!?)`'"/])/i.test(msg);
        }
        return false;
    };

    const formatSafeApiFailureSummary = (error) => {
        if (!error) return '请求失败';
        if (error.name === 'AbortError') return '已取消';
        if (error.name === 'TimeoutError') return '响应超时';
        if (error.retryableEmptyToolReply) return '空工具回复';
        if (Number.isInteger(error.status)) {
            if (error.status === 401 || error.status === 403) return `鉴权失败 (HTTP ${error.status})`;
            if (error.status === 404) return '接口或模型不存在 (HTTP 404)';
            if (error.status === 429) return '请求限流或额度不足 (HTTP 429)';
            if (error.status === 400) return '请求参数错误 (HTTP 400)';
            if (error.status >= 500) return `服务端异常 (HTTP ${error.status})`;
            return `HTTP ${error.status} 请求失败`;
        }
        return '接口返回异常';
    };

    const requestEmbeddings = async ({ baseUrl, apiKey, apiFormat = 'auto', model, inputs, signal } = {}) => {
        const protocol = resolveApiProtocol(baseUrl, apiFormat);
        const list = Array.isArray(inputs) ? inputs : [inputs];
        if (protocol !== 'gemini') {
            return requestJson({
                url: buildApiEndpoint(baseUrl, 'embeddings'),
                apiKey,
                signal,
                protocol: 'openai',
                body: { model, input: list.length === 1 ? list[0] : list }
            });
        }

        const root = buildGeminiApiRoot(baseUrl);
        const cleanModel = cleanGeminiModelId(model);
        const modelPath = `models/${cleanModel}`;

        const embedSingle = async (text) => {
            const resp = await requestJson({
                url: `${root}/models/${encodeURIComponent(cleanModel)}:embedContent`,
                apiKey,
                signal,
                protocol: 'gemini',
                body: { model: modelPath, content: { parts: [{ text }] } }
            });
            const values = resp?.embedding?.values;
            if (!Array.isArray(values) || values.length === 0) {
                throw new Error('Gemini 向量接口未返回有效向量数组');
            }
            return { values, usage: mapGeminiUsage(resp?.usageMetadata) };
        };

        if (list.length === 1) {
            const one = await embedSingle(list[0]);
            return { data: [{ index: 0, embedding: one.values }], usage: one.usage };
        }

        try {
            const resp = await requestJson({
                url: `${root}/models/${encodeURIComponent(cleanModel)}:batchEmbedContents`,
                apiKey,
                signal,
                protocol: 'gemini',
                body: {
                    requests: list.map(text => ({
                        model: modelPath,
                        content: { parts: [{ text }] }
                    }))
                }
            });
            const rows = Array.isArray(resp?.embeddings) ? resp.embeddings : [];
            if (rows.length !== list.length) {
                throw new Error('Gemini 批量向量接口返回条数与请求不一致');
            }
            return {
                data: rows.map((row, index) => ({ index, embedding: Array.isArray(row?.values) ? row.values : [] })),
                usage: mapGeminiUsage(resp?.usageMetadata)
            };
        } catch (batchErr) {
            if (signal?.aborted || batchErr?.name === 'AbortError' || !isGeminiBatchUnsupportedError(batchErr)) {
                throw batchErr;
            }
            const data = [];
            for (let i = 0; i < list.length; i++) {
                if (signal?.aborted) {
                    const abortErr = new Error('Aborted');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                const one = await embedSingle(list[i]);
                data.push({ index: i, embedding: one.values });
            }
            return { data, usage: null };
        }
    };

    // --- Chat Completion (OpenAI & Gemini Native) ---
    const requestChatCompletionOnce = async (options, attempt) => {
        const startedAt = Date.now();
        const logResponse = options.logResponse || options.replyInTool;
        let rawResponse = '';
        let streamResponse = null;
        const result = { content: '', reasoning: '', refusal: '', toolCalls: [], assistantMessage: null, usage: null, finishReason: null, isStream: false };
        let receivedPayload = false;
        let pendingContent = '';
        let pendingReasoning = '';
        const calls = new Map();
        const assistantMetadata = {};
        let toolsChanged = false;
        const toolSnapshot = () => [...calls.entries()].sort(([a], [b]) => a - b).map(([index, call]) => ({
            ...call, index, function: { ...call.function }
        }));
        const getReplyCall = () => [...calls.values()].find(call => call.function.name === replyTool.function.name);
        let plainContent = '';
        let refusal = '';
        let failure = null;
        let delegatedRetry = false;
        let replyPosition = null;
        let replyClosed = false;
        let emittedAnyOutput = false;
        let geminiCallSeq = 0;
        const geminiPartsLog = [];

        const invalidReply = () => new Error('输出正文工具的参数格式错误，应为仅含 content 字符串的 JSON 对象');
        // 只解码已经收齐的字符串字符，JSON 外壳和未收齐的转义不会进入正文。
        const readReplyDelta = () => {
            const replyCall = getReplyCall();
            if (!replyCall || replyClosed) return '';
            const source = replyCall.function.arguments;
            if (replyPosition === null) {
                const header = /^\s*\{\s*"content"\s*:\s*"/.exec(source);
                if (!header) return '';
                replyPosition = header[0].length;
            }
            let text = '';
            let lastPosition = replyPosition;
            while (replyPosition < source.length) {
                const char = source[replyPosition];
                if (char === '"') { replyPosition++; replyClosed = true; break; }
                if (char.charCodeAt(0) < 32) throw invalidReply();
                let size = 1;
                if (char === '\\') {
                    const escape = source[replyPosition + 1];
                    if (!escape) break;
                    if (escape === 'u') {
                        const digits = source.slice(replyPosition + 2, replyPosition + 6);
                        if (/[^\da-f]/i.test(digits)) throw invalidReply();
                        if (digits.length < 4) break;
                        size = 6;
                    } else {
                        if (!'"\\/bfnrt'.includes(escape)) throw invalidReply();
                        size = 2;
                    }
                }
                lastPosition = replyPosition;
                text += size === 1 ? char : JSON.parse('"' + source.slice(replyPosition, replyPosition + size) + '"');
                replyPosition += size;
            }
            if (!replyClosed && /[\uD800-\uDBFF]$/.test(text)) {
                replyPosition = lastPosition;
                text = text.slice(0, -1);
            }
            return text;
        };

        const protocol = options.protocol === 'gemini' || options.protocol === 'openai'
            ? options.protocol
            : resolveApiProtocol(options.baseUrl || options.url, options.apiFormat);

        const finish = () => {
            const nativeCalls = toolSnapshot();
            const replyCalls = nativeCalls.filter(call => call.function.name === replyTool.function.name);
            result.toolCalls = nativeCalls.filter(call => !options.replyInTool || call.function.name !== replyTool.function.name);
            if (nativeCalls.length && (result.finishReason === 'content_filter' || refusal.trim())) throw new Error('API 已停止工具输出');
            if (result.toolCalls.length) {
                // 工具调用必须保留服务端 ID；伪造 ID 会破坏下一轮的调用/结果配对。
                if (replyCalls.length || result.toolCalls.some(call => !call.id || call.type !== 'function' || !call.function.name)
                    || new Set(result.toolCalls.map(call => call.id)).size !== result.toolCalls.length) {
                    throw new Error('API 返回的工具调用不完整或混用了回复工具，请重新尝试');
                }
                if (protocol === 'gemini' && geminiPartsLog.length > 0) {
                    assistantMetadata.extra_content = {
                        ...(assistantMetadata.extra_content && typeof assistantMetadata.extra_content === 'object' ? assistantMetadata.extra_content : {}),
                        gemini_parts: geminiPartsLog.map(p => ({ ...p }))
                    };
                }
                result.assistantMessage = {
                    role: 'assistant',
                    content: plainContent || null,
                    ...assistantMetadata,
                    tool_calls: result.toolCalls.map(({ index, ...call }) => call)
                };
                if (options.replyInTool) {
                    pendingContent += plainContent;
                    result.content = plainContent;
                }
                return result;
            }
            if (!options.replyInTool) return result;
            if (result.finishReason === 'content_filter' || refusal.trim()) throw new Error('API 已停止工具输出');
            if (replyCalls.length > 1) throw invalidReply();
            const replyArguments = getReplyCall()?.function.arguments || '';
            if (replyArguments.trim()) {
                let payload;
                try { payload = JSON.parse(replyArguments); }
                catch (_) {
                    if (replyPosition === null || (replyClosed && replyArguments.slice(replyPosition).trim())) throw invalidReply();
                    // 容忍末尾缺失的 JSON 闭合符号，保留已经解码的正文。
                }
                if (payload !== undefined) {
                    if (!payload || typeof payload.content !== 'string' || Object.keys(payload).length !== 1
                        || !payload.content.startsWith(result.content)) throw invalidReply();
                    pendingContent += payload.content.slice(result.content.length);
                    result.content = payload.content;
                }
            }
            // 响应结束后才选普通正文兜底，避免与稍后到来的工具正文重复。
            if (!result.content.trim()) {
                if (!plainContent.trim()) {
                    throw Object.assign(new Error('API 未返回抗截断输出，可能触发了空回或站点不支持，请重新尝试。'), {
                        // 已有思考或工具调用时不算真正空回，也不重试。
                        retryableEmptyToolReply: !calls.size && !result.reasoning.trim()
                    });
                }
                pendingContent += plainContent;
                result.content += plainContent;
            }
            return result;
        };

        const acceptOpenAi = data => {
            if (streamResponse) {
                const { choices = [], ...metadata } = data;
                streamResponse = mergeResponseDelta(streamResponse, metadata);
                choices.forEach((choice, position) => {
                    const { delta, message, ...fields } = choice;
                    const index = choice.index ?? position;
                    const previous = streamResponse.choices[index] || {};
                    streamResponse.choices[index] = {
                        ...mergeResponseDelta(previous, fields),
                        // 完整 message 不是增量；补齐已有字段，不能覆盖此前的思考或重复拼接正文。
                        message: delta ? mergeResponseDelta(previous.message, delta)
                            : message ? mergeResponseDelta(previous.message, message, false) : previous.message
                    };
                });
            }
            receivedPayload = true;
            result.usage = getApiUsagePayload(data) || result.usage;
            const choice = data.choices?.[0] || {};
            const message = choice.delta || choice.message || {};
            let content = readTextContent(message.content ?? choice.text);
            const reasoning = extractNativeReasoning(message) || extractNativeReasoning(choice);
            plainContent += content;
            refusal += readTextContent(message.refusal);
            result.refusal = refusal;
            // 保留转接接口返回的签名和推理字段，原样用于本轮工具结果回传，不混进聊天正文。
            for (const key of ['reasoning_content', 'reasoning', 'reasoning_details', 'extra_content']) {
                if (message[key] == null) continue;
                assistantMetadata[key] = typeof message[key] === 'string'
                    ? (assistantMetadata[key] || '') + message[key]
                    : message[key];
            }
            for (const [position, part] of (message.tool_calls || []).entries()) {
                const index = part.index ?? position;
                if (!Number.isInteger(index) || index < 0 || (part.type && part.type !== 'function')) throw new Error('API 返回了无效的工具调用');
                let call = calls.get(index);
                if (!call) {
                    call = { id: '', type: 'function', function: { name: '', arguments: '' } };
                    calls.set(index, call);
                }
                if (part.id && call.id && part.id !== call.id) throw new Error('API 返回了冲突的工具调用 ID');
                call.id = part.id || call.id;
                for (const key of ['name', 'arguments']) {
                    if (part.function?.[key] == null) continue;
                    if (typeof part.function[key] !== 'string') throw new Error('API 工具参数应为 JSON 字符串');
                    call.function[key] += part.function[key];
                }
                if (part.extra_content) call.extra_content = { ...call.extra_content, ...part.extra_content };
                toolsChanged = true;
                emittedAnyOutput = true;
            }
            if (options.replyInTool) content = readReplyDelta();
            if (content) emittedAnyOutput = true;
            result.content += content;
            result.reasoning += reasoning;
            result.finishReason = choice.finish_reason ?? result.finishReason;
            pendingContent += content;
            pendingReasoning += reasoning;
        };

        const pushGeminiPartLog = (kind, text, sig) => {
            const last = geminiPartsLog[geminiPartsLog.length - 1];
            if (!sig && last && last.kind === kind && !last.thoughtSignature) {
                last.text += text;
            } else {
                geminiPartsLog.push({ kind, text, ...(sig ? { thoughtSignature: sig } : {}) });
            }
        };

        const acceptGemini = data => {
            if (!data || typeof data !== 'object') return;
            receivedPayload = true;
            const mappedUsage = mapGeminiUsage(data.usageMetadata);
            if (mappedUsage) result.usage = mappedUsage;

            // Priority 1: promptFeedback.blockReason (even when candidates is empty/absent)
            if (data.promptFeedback?.blockReason) {
                result.finishReason = 'content_filter';
                return;
            }

            const candidate = Array.isArray(data.candidates) ? data.candidates[0] : null;
            if (!candidate) return;
            const mappedReason = mapGeminiFinishReason(candidate.finishReason);
            if (mappedReason) result.finishReason = mappedReason;

            const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
            let chunkText = '';
            let chunkReasoning = '';

            for (const part of parts) {
                if (!part || typeof part !== 'object') continue;
                const sig = String(part.thoughtSignature || part.thought_signature || '');
                if (part.thought === true && typeof part.text === 'string') {
                    chunkReasoning += part.text;
                    pushGeminiPartLog('thought', part.text, sig);
                    continue;
                }
                if (part.functionCall && typeof part.functionCall === 'object') {
                    const fc = part.functionCall;
                    const idx = geminiCallSeq++;
                    const fnName = String(fc.name || '').trim();
                    if (!fnName) throw new Error('Gemini 返回了缺少名称的工具调用');
                    const callId = (typeof fc.id === 'string' && fc.id.trim()) ? fc.id.trim() : `gemini_call_${idx + 1}`;
                    const argsObj = fc.args === undefined ? {} : fc.args;
                    if (typeof argsObj !== 'string' && (!argsObj || typeof argsObj !== 'object' || Array.isArray(argsObj))) {
                        throw new Error('Gemini 返回了非法的工具调用参数');
                    }
                    const argsStr = typeof argsObj === 'string' ? argsObj : JSON.stringify(argsObj);
                    const callEntry = {
                        id: callId,
                        type: 'function',
                        function: { name: fnName, arguments: argsStr },
                        ...(sig ? { extra_content: { google: { thought_signature: sig } } } : {})
                    };
                    calls.set(idx, callEntry);
                    geminiPartsLog.push({ kind: 'functionCall', callId, name: fnName, ...(sig ? { thoughtSignature: sig } : {}) });
                    toolsChanged = true;
                    emittedAnyOutput = true;
                    continue;
                }
                if (typeof part.text === 'string') {
                    chunkText += part.text;
                    pushGeminiPartLog('text', part.text, sig);
                }
            }

            plainContent += chunkText;
            let visibleDelta = chunkText;
            if (options.replyInTool) {
                visibleDelta = readReplyDelta();
            }
            if (visibleDelta) emittedAnyOutput = true;
            result.content += visibleDelta;
            result.reasoning += chunkReasoning;
            pendingContent += visibleDelta;
            pendingReasoning += chunkReasoning;
        };

        const accept = protocol === 'gemini' ? acceptGemini : acceptOpenAi;

        try {
            options.onBeforeRequest?.();
            // Synthesize tools (including output_reply when replyInTool is enabled) BEFORE protocol-specific serialization
            const tools = [...(options.tools || []), ...(options.replyInTool && !options.requireTool ? [replyTool] : [])];
            const toolChoice = options.requireTool || (options.replyInTool && options.tools?.length) ? 'required'
                : options.replyInTool ? { type: 'function', function: { name: replyTool.function.name } } : 'auto';

            let targetUrl;
            let requestBody;
            let sentThinkingConfig = false;

            if (protocol === 'gemini') {
                const root = buildGeminiApiRoot(options.baseUrl || options.url);
                const cleanModel = cleanGeminiModelId(options.model);
                targetUrl = options.stream
                    ? `${root}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`
                    : `${root}/models/${encodeURIComponent(cleanModel)}:generateContent`;

                const { systemParts, contents } = convertOpenAiMessagesToGemini(options.messages);
                const generationConfig = {};
                if (options.temperature !== undefined) generationConfig.temperature = options.temperature;
                if (Number.isInteger(options.maxTokens) && options.maxTokens > 0) generationConfig.maxOutputTokens = options.maxTokens;
                if (!options._omitThinkingConfig && options.reasoningEffort) {
                    const thinkingConfig = buildGeminiThinkingConfig(options.model, options.reasoningEffort);
                    if (thinkingConfig) {
                        generationConfig.thinkingConfig = thinkingConfig;
                        sentThinkingConfig = true;
                    }
                }

                requestBody = {
                    contents,
                    ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
                    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
                    safetySettings: GEMINI_SAFETY_CATEGORIES.map(category => ({ category, threshold: 'BLOCK_NONE' }))
                };

                if (tools.length) {
                    requestBody.tools = [{
                        functionDeclarations: tools.map(t => ({
                            name: t.function.name,
                            description: t.function.description || '',
                            ...(t.function.parameters ? { parameters: cleanGeminiSchema(t.function.parameters) } : {})
                        }))
                    }];
                    const fnConfig = toolChoice === 'required'
                        ? { mode: 'ANY' }
                        : (typeof toolChoice === 'object' && toolChoice?.function?.name
                            ? { mode: 'ANY', allowedFunctionNames: [toolChoice.function.name] }
                            : { mode: 'AUTO' });
                    requestBody.toolConfig = { functionCallingConfig: fnConfig };
                }
            } else {
                targetUrl = options.url || buildApiEndpoint(options.baseUrl, 'chat/completions');
                const omitParallelToolCalls = isGoogleOpenAiCompatEndpoint(targetUrl, 'openai');
                requestBody = {
                    model: options.model,
                    messages: options.messages,
                    temperature: options.temperature,
                    ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
                    ...(Number.isInteger(options.maxTokens) && options.maxTokens > 0 ? { max_tokens: options.maxTokens } : {}),
                    ...(tools.length ? {
                        tools,
                        tool_choice: toolChoice,
                        ...(omitParallelToolCalls ? {} : { parallel_tool_calls: false })
                    } : {}),
                    stream: !!options.stream,
                    ...(options.stream ? { stream_options: { include_usage: true } } : {})
                };
            }

            return await withApiResponse({
                ...options,
                protocol,
                url: targetUrl,
                body: requestBody
            }, async (response, touch) => {
                const eventStream = response.headers.get('content-type')?.includes('text/event-stream');
                let rawText;
                if (!eventStream) {
                    rawText = await response.text();
                    if (!/^\s*(?:data:|:)/.test(rawText)) {
                        if (logResponse) rawResponse = rawText;
                        accept(parsePayload(rawText, response.status));
                        return finish();
                    }
                }
                if (logResponse) streamResponse = { choices: [] };
                result.isStream = !!options.stream;
                let buffer = '';
                let eventLines = [];
                let done = false;
                let flushPromise = Promise.resolve();
                const flush = () => {
                    if (!result.isStream || (!pendingContent && !pendingReasoning && !toolsChanged)) return;
                    const delta = {
                        content: pendingContent,
                        reasoning: pendingReasoning,
                        ...(toolsChanged ? {
                            toolCalls: toolSnapshot().filter(call => call.function.name
                                && !(options.replyInTool && replyTool.function.name.startsWith(call.function.name)))
                        } : {})
                    };
                    pendingContent = pendingReasoning = '';
                    toolsChanged = false;
                    flushPromise = flushPromise.then(() => options.onDelta?.(delta));
                    // 立即挂上处理器，最终仍由 await 抛出回调错误。
                    flushPromise.catch(() => {});
                };
                const dispatch = () => {
                    if (!eventLines.length) return;
                    const payload = eventLines.join('\n');
                    eventLines = [];
                    if (payload.trim() === '[DONE]') {
                        done = true;
                        return;
                    }
                    if (payload.trim()) accept(parsePayload(payload, response.status));
                };
                const readLine = line => {
                    if (done) return;
                    if (!line.trim()) dispatch();
                    else if (line.startsWith('data:')) {
                        // 部分兼容接口省略事件间空行，但多行 JSON 仍需等它完整。
                        let complete = eventLines.join('\n').trim() === '[DONE]';
                        try { JSON.parse(eventLines.join('\n')); complete = true; } catch (_) { }
                        if (complete) dispatch();
                        if (!done) eventLines.push(line.slice(5).replace(/^ /, ''));
                    }
                };
                const feed = text => {
                    buffer += text;
                    const lines = buffer.split(/\r\n|\n|\r(?!$)/);
                    buffer = lines.pop();
                    lines.forEach(readLine);
                };
                const reader = rawText === undefined ? response.body.getReader() : null;
                const decoder = new TextDecoder();
                const interval = setInterval(flush, 60);
                try {
                    if (reader) {
                        while (!done) {
                            const chunk = await reader.read();
                            touch();
                            if (chunk.done) break;
                            feed(decoder.decode(chunk.value, { stream: true }));
                        }
                        feed(decoder.decode());
                    } else feed(rawText);
                    // 兼容缺失最后换行的完整 JSON；损坏 JSON 必须报错，不能伪装成功。
                    if (!done) { readLine(buffer.replace(/\r$/, '')); dispatch(); }
                    if (!receivedPayload) throw new Error('API 未返回有效的模型响应');
                    return finish();
                } finally {
                    clearInterval(interval);
                    if (reader) {
                        try { await reader.cancel(); } catch (_) { }
                        reader.releaseLock();
                    }
                    flush();
                    await flushPromise;
                }
            });
        } catch (error) {
            if (protocol === 'gemini' && !options._omitThinkingConfig
                && shouldRetryGeminiWithoutThinkingConfig(error, Boolean(options.reasoningEffort && buildGeminiThinkingConfig(options.model, options.reasoningEffort)), emittedAnyOutput, options.signal)) {
                console.warn('Gemini 原生接口不支持当前 thinkingConfig，已移除思考配置并降级重试一次');
                delegatedRetry = true;
                try {
                    return await requestChatCompletionOnce({ ...options, _omitThinkingConfig: true }, attempt + 1);
                } catch (retryErr) {
                    if (retryErr && typeof retryErr === 'object') retryErr.thinkingConfigRetried = true;
                    failure = retryErr;
                    throw retryErr;
                }
            }
            failure = error;
            throw error;
        } finally {
            if (logResponse && !delegatedRetry) {
                const tag = options.logResponse ? '[模型输出][最新一次]' : '[Gemini抗截断]';
                if (failure) {
                    console.info(tag, {
                        模型: options.model,
                        次数: attempt,
                        结果: formatSafeApiFailureSummary(failure),
                        ...(Number.isInteger(failure.status) ? { 状态码: failure.status } : {})
                    });
                } else {
                    console.info(tag, {
                        模型: options.model,
                        次数: attempt,
                        结果: '成功',
                        响应体: rawResponse || (streamResponse ? JSON.stringify(streamResponse) : '')
                    });
                }
            }
            // 在业务层 JSON/模板校验之前记账；部分流式响应后中止也不会漏掉已返回的用量。
            if (receivedPayload) options.onUsage?.(result.usage, {
                isStream: result.isStream, durationMs: Date.now() - startedAt,
                outputCharacters: [...calls.values()].reduce((sum, call) => sum + call.function.arguments.length, 0) + plainContent.length + result.reasoning.length
            });
        }
    };

    const requestChatCompletion = async options => {
        for (let attempt = 1; ; attempt++) {
            try { return await requestChatCompletionOnce(options, attempt); }
            catch (error) {
                if (error?.thinkingConfigRetried || !error.retryableEmptyToolReply || attempt >= 3 || options.signal?.aborted) throw error;
            }
        }
    };

    window.RPHubApiUtils = Object.freeze({
        normalizeApiFormat,
        stripKnownApiTail,
        resolveApiProtocol,
        isGoogleOpenAiCompatEndpoint,
        buildOpenAiApiRoot,
        buildGeminiApiRoot,
        buildApiEndpoint,
        normalizeProtocolBaseUrl,
        cleanGeminiModelId,
        cleanGeminiSchema,
        buildGeminiThinkingConfig,
        convertOpenAiMessagesToGemini,
        buildUserInputToolMessages
    });
    window.RPHubApiClient = Object.freeze({
        requestChatCompletion,
        requestJson,
        requestModels,
        requestEmbeddings
    });
})();
