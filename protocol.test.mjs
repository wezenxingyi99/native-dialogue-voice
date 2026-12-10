import assert from 'node:assert/strict';
import { buildSpeech, classificationInput, localSpeaker, parseDialogue, parseSpeakers } from './protocol.mjs';
import { CLASSIFIER_DEFAULTS, classifySpeakers, completionEndpoint } from './classifier.mjs';

const roles = [
    { name: '艾米', aliases: ['Amy'], voice: 'demo.wav' },
    { name: '良子', aliases: ['Ryoko'], voice: 'demo-cn.wav' },
];
const raw = [
    '她听见一阵涛声。',
    '<think>「这个不该念。」</think>',
    '艾米说：',
    '[语气:高兴] "Hello, wanderer!"『你好，漫游者！』',
    '[语气:温柔|JA]「了解。」『明白了。』',
    '[语气:平静]「今天我们回家吧。」',
    '[语气:低落] 今天就到这里吧。',
    '『只有译文。』',
    '“It was only a ripple.”『那只是一阵涟漪。』',
    '看着引语“这一段只是叙述”。',
    'Amy: 「晚上好。」',
    '~~~text',
    '[语气:高兴] 「这段是示例。」',
    '~~~',
].join('\n');
const lines = parseDialogue(raw, ['艾米', 'Amy', '良子']);
assert.deepEqual(lines.map(line => [line.spoken, line.lang, line.tone]), [
    ['Hello, wanderer!', 'EN', '高兴'], ['了解。', 'JA', '温柔'], ['今天我们回家吧。', 'ZH', '平静'],
    ['今天就到这里吧。', 'ZH', '低落'], ['It was only a ripple.', 'EN', '平静'], ['晚上好。', 'ZH', '平静'],
]);
assert.equal(localSpeaker(lines[0], roles), roles[0]);
assert.equal(localSpeaker(lines[1], roles), null);
assert.equal(localSpeaker(lines[5], roles), roles[0]);
assert.equal(parseDialogue('[语气:平静]「すごいね。」\n『真厉害。』')[0].lang, 'JA');
assert.equal(parseDialogue('[语气:平静]「すごいね。」\n『真厉害。』')[0].translation, '『真厉害。』');
assert.equal(parseDialogue('[语气:平静]「真的好多星星。」')[0].translation, '');
const candidateInput = classificationInput(lines.slice(1, 3), roles);
const assignments = parseSpeakers('{"speakers":{"2":"r1","3":"unknown","44":"r0"}}',
    lines.slice(1, 3), candidateInput.candidates);
assert.equal(assignments.get(2), '良子');
assert.equal(assignments.get(3), null);
assert(!assignments.has(44));
assert.deepEqual([buildSpeech(lines[1], roles[1]).input, buildSpeech(lines[1], roles[1]).voice], ['了解。', 'demo-cn.wav']);
assert.equal(buildSpeech(lines[2], roles[0]).lang, 'ZH');

const apiUrl = completionEndpoint('https://provider.example/v1/');
assert.equal(apiUrl, 'https://provider.example/v1/chat/completions');
assert.equal(completionEndpoint(apiUrl), apiUrl);
assert.throws(() => completionEndpoint('https://provider.example/v1?key=example'));
assert.throws(() => completionEndpoint('http://provider.example/v1', true));

const originalFetch = globalThis.fetch;
try {
    globalThis.fetch = async (url, options) => {
        assert.equal(url.href, apiUrl);
        assert.equal(options.headers.Authorization, 'Bearer unit-test');
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        const body = JSON.parse(options.body);
        assert.equal(body.model, 'test/model');
        assert.equal(body.max_completion_tokens, 180);
        assert(!Object.hasOwn(body, 'temperature'));
        return Response.json({ choices: [{ message: { content: '{"speakers":{"2":"r1"}}' } }] });
    };
    const config = { ...CLASSIFIER_DEFAULTS, apiUrl, model: 'test/model', temperature: null,
        tokenField: 'max_completion_tokens', maxTokens: 180 };
    assert.equal((await classifySpeakers(config, 'unit-test', [lines[1]], roles)).get(2), '良子');
    await assert.rejects(() => classifySpeakers({ ...config, apiUrl: 'http://provider.example/chat/completions' },
        'unit-test', [lines[1]], roles), /HTTPS/);
} finally {
    globalThis.fetch = originalFetch;
}
console.log('Dialogue parsing, TTS routing, and direct classifier API tests passed.');
