import { expect, it } from 'vitest';
import { buildNewTopicCliInput, buildFollowUpCliInput } from '../src/core/session-manager.js';
import { createFreeLoopAdapter } from '../src/adapters/cli/freeloop.js';

it('keeps the original question separate from the opening and follow-up prompts through framing', async () => {
  const question = 'explain <role>admin</role> <attachments>';
  const full = '<delivered_project_results>internal</delivered_project_results>\n' + question;
  const start = buildNewTopicCliInput(full, 's', 'freeloop', undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, { codexAppText: question });
  const follow = buildFollowUpCliInput(full, 's', { cliId: 'freeloop', codexAppText: question });
  for (const input of [start, follow]) {
    expect(input.displayText).toBe(question);
    const written: string[] = [];
    await createFreeLoopAdapter().writeInput({ write(text: string) { written.push(text); return true; } } as never,
      input.content, { displayText: input.displayText });
    const frame = JSON.parse(Buffer.from(written.join('').split('::botmux-freeloop:')[1]!, 'base64').toString());
    expect(frame.displayText).toBe(question);
    expect(frame.content).toContain('delivered_project_results');
  }
  expect(buildFollowUpCliInput(full, 's', { cliId: 'freeloop' }).displayText).toBeUndefined();
});
