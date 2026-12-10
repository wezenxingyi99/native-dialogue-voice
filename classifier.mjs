import { classificationInput, parseSpeakers, SPEAKER_PROMPT } from './protocol.mjs';

export const CLASSIFIER_DEFAULTS = {
    enabled: false,
    apiUrl: '',
    model: '',
    temperature: 0,
    tokenField: 'max_tokens',
    maxTokens: 400,
    timeout: 18,
    contextTurns: 0,
};

export function completionEndpoint(value, securePage = false) {
    let url;
    try {
        url = new URL(value.trim());
    } catch {
        throw new Error('请填写完整的副模型 API 地址，包括 https:// 或 http://。');
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('副模型 API 地址请使用 HTTP(S)，密钥单独填写，不在地址里加查询参数。');
    }
    if (securePage && url.protocol !== 'https:') {
        throw new Error('HTTPS 酒馆需要 HTTPS 的副模型 API 地址。');
    }
    const path = url.pathname.replace(/\/+$/u, '');
    url.pathname = path.endsWith('/chat/completions') ? path : path + '/chat/completions';
    return url.href;
}

export async function classifySpeakers(config, apiKey, lines, roles, signal, cues) {
    const input = classificationInput(lines, roles, cues);
    const url = new URL(config.apiUrl);
    const isDeepSeek = url.origin === 'https://api.deepseek.com';
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) {
        const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
        if (url.protocol !== 'https:' && !loopback) throw new Error('发送 API 密钥需要 HTTPS。');
        headers.Authorization = 'Bearer ' + apiKey;
    }
    const body = {
        model: config.model,
        stream: false,
        [isDeepSeek ? 'max_tokens' : config.tokenField]: config.maxTokens,
        messages: [
            { role: 'system', content: SPEAKER_PROMPT },
            { role: 'user', content: JSON.stringify(input) },
        ],
    };
    if (isDeepSeek) {
        body.thinking = { type: 'disabled' };
        body.response_format = { type: 'json_object' };
    }
    if (config.temperature !== null) body.temperature = config.temperature;

    let response;
    let data;
    try {
        const deadline = AbortSignal.timeout(config.timeout * 1000);
        response = await fetch(url, {
            method: 'POST', headers, body: JSON.stringify(body),
            redirect: 'error', credentials: 'omit', cache: 'no-store',
            referrerPolicy: 'no-referrer',
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
        if (response.ok) data = await response.json();
    } catch (error) {
        if (error.name === 'TimeoutError') throw new Error('副模型请求超时。');
        if (error instanceof SyntaxError) throw new Error('副模型没有返回有效的 JSON 响应。');
        if (error.name === 'AbortError') throw error;
        throw new Error('无法连接副模型，请检查 API 地址、网络和服务商的 CORS 设置。');
    }

    if (!response.ok) {
        if ([401, 403].includes(response.status)) throw new Error('副模型拒绝授权，请检查这里填写的 API 密钥和模型权限。');
        if (response.status === 404) throw new Error('副模型返回 404，请核对 API 地址和模型名。');
        if (response.status === 429) throw new Error('副模型触发限流或额度限制。');
        throw new Error('副模型请求失败（HTTP ' + response.status + '）。');
    }
    const choice = data?.choices?.[0];
    if (choice?.finish_reason === 'length') throw new Error('副模型回复被输出上限截断，请调高输出 Token 上限后重试。');
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('副模型没有返回说话人结果。');
    try {
        return parseSpeakers(content, lines, input.candidates);
    } catch {
        throw new Error('副模型没有返回可识别的角色映射。');
    }
}
