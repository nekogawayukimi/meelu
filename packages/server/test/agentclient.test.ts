import { describe, it, expect } from 'vitest';
import { describeAgentError } from '../src/agentClient.js';

function err(code: string) {
  return Object.assign(new Error(`connect ${code} /run/meelu/agent.sock`), { code });
}

describe('describeAgentError', () => {
  it('explique un refus de droits (EACCES)', () => {
    const m = describeAgentError('/run/meelu/agent.sock', err('EACCES'));
    expect(m).toContain('meelu-agent injoignable : connect EACCES');
    expect(m).toContain('root:meelu 0750');
    expect(m).toContain('ls -ld /run/meelu /run/meelu/agent.sock');
  });
  it('distingue agent arrêté et socket absent', () => {
    expect(describeAgentError('/run/meelu/agent.sock', err('ENOENT'))).toContain("n'est pas démarré");
    expect(describeAgentError('/run/meelu/agent.sock', err('ECONNREFUSED'))).toContain('personne');
    expect(describeAgentError('/x.sock', err('EPIPE'))).toBe('meelu-agent injoignable : connect EPIPE /run/meelu/agent.sock');
  });
});
