import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHIPPED = fileURLToPath(new URL('../../integrations/targets/antigravity/skills/dsh-taskbridge/SKILL.md', import.meta.url));

export function readAntigravityRuleFiles(path = SHIPPED) {
  const entry = readFileSync(path, 'utf8');
  assert.match(entry, /\]\(\.\/rules-reference\.md\)/u, `${path} must link to its rules reference`);
  const dir = dirname(path);
  const referencePath = join(dir, 'rules-reference.md');
  const reference = readFileSync(referencePath, 'utf8');
  const sharedPath = join(dir, 'shared.md');
  const isolatedPath = join(dir, 'isolated.md');
  const shared = existsSync(sharedPath) ? readFileSync(sharedPath, 'utf8') : '';
  const isolated = existsSync(isolatedPath) ? readFileSync(isolatedPath, 'utf8') : '';
  return { entry, reference, referencePath, shared, sharedPath, isolated, isolatedPath };
}

export function antigravityRuleText(path) {
  const { entry, shared, isolated, reference } = readAntigravityRuleFiles(path);
  return `${entry}\n${shared}\n${isolated}\n${reference}`;
}
