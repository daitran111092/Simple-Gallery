import { serializePolicy, type Policy, type PolicyStore } from './access.js';
import type { Storage } from './storage.js';

export type EditResult = 'ok' | 'unchanged' | 'conflict' | 'invalid';

export class PolicyEditor {
  constructor(
    private readonly store: Pick<PolicyStore, 'readForWrite' | 'invalidate'>,
    private readonly put: Storage['putConditional'],
    private readonly key: string,
    private readonly fallbackAdmins: string[],
  ) {}

  async update(mutate: (p: Policy) => Policy): Promise<EditResult> {
    const read = await this.store.readForWrite();
    if (read.state === 'invalid') return 'invalid';
    const base: Policy =
      read.state === 'ok'
        ? read.policy
        : { admins: new Set(this.fallbackAdmins.map((e) => e.toLowerCase())), users: new Map() };
    const next = mutate(base);
    // Nothing to record and no file yet: don't create access.yaml (would freeze ADMIN_EMAILS into it).
    const empty = next.users.size === 0 && !next.creators?.size && !next.owners?.size;
    if (read.state === 'missing' && empty) return 'unchanged';
    const body = serializePolicy(next);
    if (read.state === 'ok' && body === serializePolicy(read.policy)) return 'unchanged';
    const cond = read.state === 'ok' ? { ifMatch: read.etag } : { ifNoneMatch: '*' as const };
    const result = await this.put(this.key, body, 'text/yaml; charset=utf-8', cond);
    if (result === 'conflict') return 'conflict';
    this.store.invalidate();
    return 'ok';
  }
}
