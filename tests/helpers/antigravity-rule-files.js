import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHIPPED = fileURLToPath(new URL('../../integrations/targets/antigravity/skills/dsh-taskbridge/SKILL.md', import.meta.url));

export function readAntigravityRuleFiles(path = SHIPPED) {
  const entry = readFileSync(path, 'utf8');
  assert.match(entry, /\]\(\.\/rules-reference\.md\)/u, `${path} must link to its rules reference`);
  const referencePath = join(dirname(path), 'rules-reference.md');
  const reference = readFileSync(referencePath, 'utf8');
  return { entry, reference, referencePath };
}

export function antigravityRuleText(path) {
  const { entry, reference } = readAntigravityRuleFiles(path);
  return `${entry}\n${reference}`;
}
